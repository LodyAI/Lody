/**
 * Isolated Vitest worker executed inside a clean detached checkout of TS baseline
 * `3878436b569d637749037c9a0eaf06d582f6c6ea` at `apps/cli/tests/__roost_3878436b5_interop__.test.ts`.
 *
 * Drives the real TS writers/readers:
 *   1. `apps/cli/src/session/roost-node-session.ts` (`createRoostNodeSessionBackendFactory`)
 *   2. `packages/shared/src/node/native-roost-session.ts` (`createNativeRoostSessionHandle`)
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeLodyHistory, fromApplicationJson, type LodyNodeHost } from '@loro-dev/roost/lody-history';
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
import { connectNativeRepo, nativeSupportsRoost } from '../../../packages/shared/src/node/native-repo';
import {
  RepoRoostNativeClient,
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
): Promise<{ readonly manager: LoroDocumentManager }> {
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
  cleanups.push(async () => {
    if (manager) await manager.cleanUp({ fast: false, preserveSessionStatus: true });
    await rm(tempDir, { recursive: true, force: true });
  });

  try {
    manager = await LoroDocumentManager.create(workspaceId, 'user-ts-interop', logger, {
      attachRemoteOnCreate: false,
      attachCloudEphemeralSinks: false,
      streamsTokens: null,
      cloudBilling: null,
      sessionHistoryFactory,
    });
    return { manager };
  } finally {
    process.env = prevEnv;
  }
}

async function exportStreamBatchesB64(stream: {
  latestTurnHeaders(limit: bigint): Promise<Array<{ turnId: Uint8Array; nextSeq: bigint }>>;
  exportUpdates(turnId: Uint8Array, fromSeq: bigint, limit: bigint): Promise<Uint8Array>;
}): Promise<string[]> {
  const headers = await stream.latestTurnHeaders(256n);
  const batchesB64: string[] = [];
  for (const header of [...headers].reverse()) {
    const bytes = await stream.exportUpdates(
      header.turnId,
      0n,
      header.nextSeq > 0n ? header.nextSeq : 1n
    );
    batchesB64.push(Buffer.from(bytes).toString('base64'));
  }
  return batchesB64;
}

const deterministicSeed = (byteVal: number): Uint8Array => new Uint8Array(32).fill(byteVal);

async function generateFixture(outputPath: string): Promise<void> {
  // Session 1: CLI daemon writer (`apps/cli/src/session/roost-node-session.ts`)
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
    expectedForkTurnId: undefined,
    operationId: 'op-edit-tail',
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
  await nodeBackend.flushLocalWrites();
  const nodeExpectedVisible = JSON.parse(JSON.stringify(await nodeBackend.readHistory()));
  const nodeStreamId = getLoroSessionHistoryStreamId(nodeWorkspaceId, nodeSessionId);
  const nodeOwner = await acquireRoostStreamsSyncOwner({ dbPath: nodeDbPath, seed: nodeSeed });
  cleanups.push(() => nodeOwner.release());
  const nodeBatchesB64 = await exportStreamBatchesB64(nodeOwner.client.stream(nodeStreamId));

  // Session 2: Desktop native writer (`packages/shared/src/node/native-roost-session.ts`)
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

  const desktopAdapter = new RepoRoostNativeClient(conn.client, nativeWorkspaceId, deterministicSeed(0x41));
  const daemonAdapter = new RepoRoostNativeClient(conn.client, nativeWorkspaceId, deterministicSeed(0x42));
  cleanups.push(async () => {
    await desktopAdapter.closeAsync();
    await daemonAdapter.closeAsync();
  });

  const handle = createNativeRoostSessionHandle(desktopAdapter, nativeWorkspaceId, nativeSessionId);
  cleanups.push(async () => handle.close());
  const daemonStream = daemonAdapter.stream(nativeStreamId);
  const daemonHistory = new NodeLodyHistory(daemonStream as unknown as LodyNodeHost, daemonAdapter.owner);

  const u1 = {
    id: 'u-native-1',
    role: 'user',
    userId: 'user-desktop',
    timestamp: '2026-12-13T00:01:00.000Z',
    status: 'pending',
    inputConfig: { prompt: 'initial middle message', content: [{ type: 'text', text: 'initial middle message' }] },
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
  expect(await handle.respondPermission('perm-native-1', permOutcome, { turnId: 'a-native-1' })).toBe(true);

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

  // Middle edit on sealed turn u-native-1 via `lody-message-state`.
  await handle.replaceTurn('u-native-1', {
    ...u1,
    inputConfig: { prompt: 'middle edited in TS', content: [{ type: 'text', text: 'middle edited in TS' }] },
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

async function verifyRustFixture(inputPath: string): Promise<void> {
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

  // 1. Decode via `apps/cli/src/session/roost-node-session.ts`.
  const nodeDir = await mkdtemp(join(tmpdir(), 'lody-roost-node-verify-'));
  cleanups.push(() => rm(nodeDir, { recursive: true, force: true }));
  const nodeDbPath = join(nodeDir, 'verify.db');
  const nodeSeed = deterministicSeed(0x51);
  const nodeOwner = await acquireRoostStreamsSyncOwner({ dbPath: nodeDbPath, seed: nodeSeed });
  cleanups.push(() => nodeOwner.release());
  const nodeStream = nodeOwner.client.stream(fixture.streamId);
  for (const batch of rawBatches) {
    await nodeStream.importBatch(batch);
  }
  const factory = createRoostNodeSessionBackendFactory({ dbPath: nodeDbPath, seed: nodeSeed });
  const { manager } = await openRealManager(fixture.workspaceId, factory);
  const sessionDoc = await manager.getOrCreateSessionDoc(fixture.sessionId, { skipAutoRead: true });
  const backend = await factory(sessionDoc, { historyBackend: 'roost' });
  cleanups.push(async () => backend.dispose?.());
  await backend.initialize({ skipAutoRead: false });
  const nodeActual = JSON.parse(JSON.stringify(await backend.readHistory())) as Array<
    Record<string, unknown>
  >;
  expect(nodeActual).toEqual(fixture.expectedVisible);
  assertRustWrittenEntriesDecoded(nodeActual, fixture.firstUserId);

  // 2. Decode via `packages/shared/src/node/native-roost-session.ts`.
  const nativeDir = await mkdtemp(join(tmpdir(), 'lody-roost-native-verify-'));
  const conn = await connectNativeRepo({ dataDir: nativeDir, launcher });
  cleanups.push(async () => {
    await conn.close().catch(() => undefined);
    await rm(nativeDir, { recursive: true, force: true }).catch(() => undefined);
  });
  expect(await nativeSupportsRoost(conn.client)).toBe(true);
  const adapter = new RepoRoostNativeClient(conn.client, fixture.workspaceId, deterministicSeed(0x52));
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
    if (mode === 'verify-rust') {
      const inPath = process.env.ROOST_INTEROP_INPUT;
      if (!inPath) throw new Error('ROOST_INTEROP_INPUT is required in verify-rust mode');
      await verifyRustFixture(inPath);
      return;
    }
    throw new Error(`Unsupported ROOST_INTEROP_MODE: ${String(mode)}`);
  }, 60_000);
});
