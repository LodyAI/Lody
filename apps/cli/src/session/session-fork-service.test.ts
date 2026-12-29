import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { withHistoryPort } from '../../tests/history-port-fixture';
import { describe, expect, it, vi } from 'vitest';
import { LoroDoc, LoroMap } from 'loro-crdt';
import { SessionDocument } from '../lib/loro/doc';
import { composeTestSessionDoc } from '../../tests/session-doc-fixture';
import { createWorktreeScriptHistoryRecorder } from './worktree/worktree-script-history';
import {
  getSessionRoomId,
  SessionStatusFactory,
  type AgentConfigId,
  type MachineId,
  type McpServerId,
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
  type SessionAcpRuntimeConfigSnapshot,
} from '@lody/shared';
import {
  createLoroSessionData,
  type SessionSnapshot,
  type SessionTurn,
} from '@lody/shared/session-data';
import { cloneHistoryThroughTurn, SessionForkService } from './session-fork-service';
import { createSessionBackend } from './session-backend';
import type {
  SessionForkOperationCleanup,
  SessionForkOperationMarker,
} from './session-fork-operation-store';

const sourceSessionId = 'source-session' as SessionId;
const targetSessionId = 'target-session' as SessionId;
const machineId = 'machine-1' as MachineId;
const agentConfigId = 'agent-config-1' as AgentConfigId;

const sourceHistory: SessionHistoryInput[] = [
  {
    id: 'user-1',
    timestamp: '2026-07-27T00:00:00.000Z',
    role: 'user',
    items: [{ type: 'text', text: 'hello' }],
    fileDiff: [],
    finished: true,
    read: true,
    status: 'handled',
    sendStatus: undefined,
  },
  {
    id: 'assistant-1',
    timestamp: '2026-07-27T00:00:01.000Z',
    role: 'assistant',
    items: [{ type: 'text', text: 'world' }],
    fileDiff: [],
    finished: true,
    read: true,
    status: undefined,
    sendStatus: undefined,
  },
];

function createForkHarness(
  failPersistReason?: string,
  options: {
    sourceBusy?: boolean;
    sourceMeta?: Partial<SessionMeta>;
    sourceRuntimeConfig?: SessionAcpRuntimeConfigSnapshot;
    supportsActiveTurnFork?: boolean;
    sourceHistory?: SessionHistoryInput[];
    worktree?: { dirty: boolean; headSha: string };
    forkOperation?: unknown;
    targetMeta?: unknown;
    targetHistory?: SessionHistoryInput[];
    targetDocMetaRecord?: unknown;
    markers?: SessionForkOperationMarker[];
    aliveRoomIds?: string[];
    storeRecordFails?: boolean;
    storeListGate?: Promise<void>;
    createSessionGate?: Promise<void>;
  } = {}
) {
  const sourceMeta = {
    id: sourceSessionId,
    machineId,
    createdAt: '2026-07-27T00:00:00.000Z',
    lastMessageAt: 1,
    title: 'Original',
    userId: 'user-1',
    status: SessionStatusFactory.idle(),
    isArchived: false,
    cliType: 'builtin',
    agentType: 'codex',
    agentConfigId,
    acpSessionId: 'acp-source',
    ...(options.worktree
      ? {
          project: {
            kind: 'local' as const,
            localProjectId: 'local-project-1' as never,
          },
        }
      : {}),
    ...options.sourceMeta,
  } as unknown as SessionMeta;
  const sourceLoro = new LoroDoc();
  for (const entry of options.sourceHistory ?? sourceHistory) {
    const map = sourceLoro
      .getList('history')
      .insertContainer(sourceLoro.getList('history').length, new LoroMap());
    for (const [key, value] of Object.entries(entry)) if (value !== undefined) map.set(key, value);
  }
  sourceLoro.commit();
  const sourceDoc = withHistoryPort({
    getMetaState: vi.fn(async () => sourceMeta),
    getDocState: vi.fn(async () => ({ acpRuntimeConfig: options.sourceRuntimeConfig })),
    getHistory: vi.fn(() => options.sourceHistory ?? sourceHistory),
    // The storage-owned snapshot service over the source doc: capture happens
    // through the port, and `read()` is the fork's full stored read.
    sessionData: createLoroSessionData({
      sessionId: sourceSessionId,
      doc: sourceLoro,
    }),
  });
  let forkOperation: unknown = options.forkOperation;
  const targetCopyFrom = vi.fn(
    (_snapshot: SessionSnapshot, _history: readonly SessionTurn[]) =>
      ({
        status: 'accepted',
        receipt: { sessionId: targetSessionId, kind: 'copy', turnIds: [] },
      }) as const
  );
  const targetDoc = withHistoryPort({
    sessionData: { snapshots: { copyFrom: targetCopyFrom } },
    waitUntilSynced: vi.fn(async () => false),
    getMetaState: vi.fn(async () => options.targetMeta),
    getHistory: vi.fn(() => options.targetHistory ?? []),
    getForkOperation: vi.fn(() => forkOperation),
    setForkOperation: vi.fn((operation) => {
      forkOperation = operation;
    }),
    syncModelSummary: vi.fn(async () => {}),
    applyAcpRuntimeConfigPatch: vi.fn(
      (_turnId: string, _patch: Parameters<SessionDocument['applyAcpRuntimeConfigPatch']>[1]) =>
        true
    ),
  });
  const persistPendingChanges = vi.fn(async (reason: string) => {
    if (reason === failPersistReason) {
      throw new Error(`persist failed: ${reason}`);
    }
  });
  const docMetadata = new Map<string, unknown>([
    [getSessionRoomId(targetSessionId), options.targetDocMetaRecord],
  ]);
  const repo = {
    getDocMeta: vi.fn(async (roomId: string) => docMetadata.get(roomId)),
    upsertDocMeta: vi.fn(async (roomId: string, patch: Partial<SessionMeta>) => {
      docMetadata.set(roomId, Object.assign({}, docMetadata.get(roomId), patch));
    }),
    deleteDoc: vi.fn(async (roomId: string) => {
      docMetadata.delete(roomId);
    }),
    getMeta: vi.fn(() => ({
      scan: vi.fn(async () =>
        (options.aliveRoomIds ?? []).map((roomId) => ({ key: ['e', roomId], value: true }))
      ),
    })),
  };
  const workspaceDocument = {
    repo,
    getOrCreateSessionDoc: vi.fn(async (sessionId: SessionId) =>
      sessionId === sourceSessionId ? sourceDoc : targetDoc
    ),
    readSessionDocTransiently: vi.fn(
      async (sessionId: SessionId, read: (doc: unknown) => Promise<unknown>) =>
        await read(sessionId === sourceSessionId ? sourceDoc : targetDoc)
    ),
    getAgentConfigById: vi.fn(async () => ({
      customAcp: undefined,
      runtimeOverrides: undefined,
      env: undefined,
    })),
    unloadDocRoom: vi.fn(async () => undefined),
    cleanSessionDoc: vi.fn(async () => undefined),
    persistPendingChanges,
  };
  const markers = [...(options.markers ?? [])];
  const forkOperationStore = {
    record: vi.fn(async (marker: SessionForkOperationMarker) => {
      if (options.storeRecordFails === true) {
        throw new Error('store write failed');
      }
      const index = markers.findIndex((entry) => entry.targetSessionId === marker.targetSessionId);
      if (index >= 0) {
        markers.splice(index, 1, marker);
      } else {
        markers.push(marker);
      }
    }),
    read: vi.fn(
      async (requestedTargetSessionId: SessionId) =>
        markers.find((entry) => entry.targetSessionId === requestedTargetSessionId) ?? null
    ),
    clear: vi.fn(async (requestedTargetSessionId: SessionId) => {
      const index = markers.findIndex(
        (marker) => marker.targetSessionId === requestedTargetSessionId
      );
      if (index >= 0) {
        markers.splice(index, 1);
      }
    }),
    list: vi.fn(async () => {
      // Capture BEFORE the gate so tests can hand recovery a stale snapshot.
      const snapshot = [...markers];
      await options.storeListGate;
      return snapshot;
    }),
  };
  const sessionManager = {
    createSession: vi.fn(async () => {
      await options.createSessionGate;
    }),
    getSession: vi.fn((sessionId: SessionId) =>
      sessionId === sourceSessionId
        ? {
            acpSessionId: 'acp-source',
            agentClient: {
              supportsActiveTurnFork: () => options.supportsActiveTurnFork === true,
            },
          }
        : { acpSessionId: 'acp-target', getWorkdir: () => process.cwd() }
    ),
    terminateSession: vi.fn(async () => undefined),
    requestSessionTerminate: vi.fn(async () => 'terminated' as const),
    resolveSessionWorkdir: vi.fn(async () => '/source/workdir'),
    resolveLocalProjectRootPath: vi.fn(async () => '/source/project-root'),
    prepareForkWorktree: vi.fn(async () => ({
      workdir: process.cwd(),
      branchName: 'lody/target-session',
    })),
    cleanupForkWorktree: vi.fn(async () => undefined),
  };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const userResolver = {
    resolve: vi.fn(async (_userId: string) => ({ name: 'User', email: 'user@example.com' })),
  };
  const service = new SessionForkService({
    workspaceDocument: workspaceDocument as never,
    sessionManager: sessionManager as never,
    userResolver,
    logger: logger as never,
    workspaceId: 'workspace-1',
    machineId,
    forkOperationStore,
    isSourceBusy: () => options.sourceBusy === true,
    inspectGitWorkdir: options.worktree
      ? vi.fn(async () => ({
          dirty: options.worktree!.dirty,
          headSha: options.worktree!.headSha,
        }))
      : undefined,
    resolveGitBranch: vi.fn(async () => 'lody/target-session'),
  });

  return {
    service,
    logger,
    userResolver,
    persistPendingChanges,
    repo,
    sessionManager,
    targetDoc,
    sourceDoc,
    workspaceDocument,
    forkOperationStore,
    markers,
  };
}

const forkSpec = {
  sourceSessionId,
  sourceTurnId: 'assistant-1',
  targetSessionId,
  requestedByUserId: 'user-1',
};

describe('cloneHistoryThroughTurn', () => {
  it('clones through the latest completed assistant turn and records the origin', () => {
    const history: SessionHistoryInput[] = [
      {
        id: 'user-1',
        timestamp: '2026-07-27T00:00:00.000Z',
        role: 'user',
        items: [{ type: 'text', text: 'hello' }],
        fileDiff: [],
        finished: true,
        read: false,
        status: 'handled',
        sendStatus: undefined,
      },
      {
        id: 'assistant-1',
        timestamp: '2026-07-27T00:00:01.000Z',
        role: 'assistant',
        items: [{ type: 'text', text: 'world' }],
        fileDiff: [{ filePath: 'src/a.ts', add: 1, del: 0 }],
        finished: true,
        read: false,
        status: undefined,
        sendStatus: undefined,
      },
    ];

    const result = cloneHistoryThroughTurn(
      history,
      'assistant-1',
      sourceSessionId,
      'Original',
      targetSessionId
    );

    expect(result).not.toBeNull();
    expect(result?.warnings.map((warning) => warning.code)).toEqual([
      'HISTORICAL_TURN_DIFF_UNAVAILABLE',
    ]);
    expect(result?.history[1]?.fileDiff).toEqual([]);
    expect(result?.history.at(-1)?.items).toEqual([
      {
        type: 'system_notice',
        name: 'session_fork_origin',
        meta: {
          sourceSessionId,
          sourceTurnId: 'assistant-1',
          sourceTitle: 'Original',
        },
      },
    ]);
  });

  it('rejects a non-latest assistant turn', () => {
    const assistant = (id: string): SessionHistoryInput => ({
      id,
      timestamp: '2026-07-27T00:00:00.000Z',
      role: 'assistant',
      items: [{ type: 'text', text: id }],
      fileDiff: [],
      finished: true,
      read: true,
      status: undefined,
      sendStatus: undefined,
    });
    expect(
      cloneHistoryThroughTurn(
        [assistant('assistant-1'), assistant('assistant-2')],
        'assistant-1',
        sourceSessionId,
        'Original',
        targetSessionId
      )
    ).toBeNull();
  });

  it('clones through an older assistant turn with an exact ACP turn boundary', () => {
    const assistant = (id: string, acpTurnId?: string): SessionHistoryInput => ({
      id,
      timestamp: '2026-07-27T00:00:00.000Z',
      role: 'assistant',
      items: [{ type: 'text', text: id }],
      fileDiff: [],
      finished: true,
      read: true,
      status: undefined,
      sendStatus: undefined,
      acpTurnId,
    });

    const result = cloneHistoryThroughTurn(
      [assistant('assistant-1', 'turn-answer-1'), assistant('assistant-2')],
      'assistant-1',
      sourceSessionId,
      'Original',
      targetSessionId
    );

    expect(result?.history.map((entry) => entry.id)).toEqual([
      'assistant-1',
      `session-fork-origin:${targetSessionId}`,
    ]);
    expect(result?.history[0]?.acpTurnId).toBe('turn-answer-1');
    expect(result?.acpTurnId).toBe('turn-answer-1');
  });

  it('clones the completed prefix while an unfinished assistant turn is active', () => {
    const history: SessionHistoryInput[] = [
      ...sourceHistory,
      {
        id: 'user-2',
        timestamp: '2026-07-27T00:00:02.000Z',
        role: 'user',
        items: [{ type: 'text', text: 'next' }],
        fileDiff: [],
        finished: true,
        read: true,
        status: 'pending',
        sendStatus: undefined,
      },
      {
        id: 'assistant-2',
        timestamp: '2026-07-27T00:00:03.000Z',
        role: 'assistant',
        items: [{ type: 'text', text: 'streaming' }],
        fileDiff: [],
        finished: false,
        read: true,
        status: undefined,
        sendStatus: undefined,
      },
    ];

    const result = cloneHistoryThroughTurn(
      history,
      'assistant-1',
      sourceSessionId,
      'Original',
      targetSessionId,
      { allowActiveTurnSuffix: true }
    );

    expect(result?.history.map((entry) => entry.id)).toEqual([
      'user-1',
      'assistant-1',
      `session-fork-origin:${targetSessionId}`,
    ]);
  });
});

const importedHistory: NonNullable<SessionMeta['externalHistory']> = {
  source: 'local-acp-history',
  provider: { cliType: 'builtin', agentType: 'codex' },
  sourceAcpSessionId: 'acp-source' as never,
  importedTurnCount: 2,
  importedTurnHashes: [],
  lastSyncAt: 1,
  status: 'synced',
};

describe('SessionForkService durability boundary', () => {
  it('never copies a private source into a team conversation', async () => {
    const h = createForkHarness();
    expect(
      await h.service.fork({ ...forkSpec, sourceSessionId: 'ps1_private' as SessionId })
    ).toMatchObject({
      success: false,
      error: { code: 'FORK_UNAVAILABLE' },
    });
    expect(h.repo.upsertDocMeta).not.toHaveBeenCalled();
  });

  it('refuses a conflicted imported source before creating a target', async () => {
    const h = createForkHarness(undefined, {
      sourceMeta: {
        acpSessionId: undefined,
        externalHistory: { ...importedHistory, status: 'sync_conflict' },
      },
    });
    expect(await h.service.fork(forkSpec)).toMatchObject({
      success: false,
      error: { code: 'FORK_UNAVAILABLE' },
    });
    expect(h.repo.upsertDocMeta).not.toHaveBeenCalled();
  });

  it.each(
    ['regular', 'worktree'].flatMap((kind) =>
      ['native', 'imported', 'later-config'].map((origin) => ({ kind, origin }))
    )
  )(
    'writes $kind fork history through the real session writer (origin=$origin)',
    async ({ kind, origin }) => {
      const imported = origin !== 'native';
      vi.useFakeTimers({ toFake: ['setImmediate'] });
      const loro = new LoroDoc();
      const doc = new SessionDocument({} as never, targetSessionId, async () => {}, {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      } as never);
      // The real storage entry: control-plane Mirror + the one shared writer.
      composeTestSessionDoc(doc, { doc: loro });
      const opaqueItems = [
        { type: 'text', text: 'answer', futureMetadata: { revision: 3 } },
        { type: 'future_item', payload: [1, null, { future: true }] },
        { type: 'text', text: 42 },
      ];
      const harness = createForkHarness(undefined, {
        ...(imported
          ? {
              sourceMeta: { acpSessionId: undefined, externalHistory: importedHistory },
              sourceRuntimeConfig: {
                acpSessionId: 'acp-source' as never,
                basedOnUserTurnId: origin === 'later-config' ? 'later-user' : 'user-1',
                revision: 1,
                modelId: 'imported-model',
              },
            }
          : {}),
        ...(kind === 'worktree' ? { worktree: { dirty: false, headSha: 'a'.repeat(40) } } : {}),
        sourceHistory: [
          sourceHistory[0]!,
          {
            ...sourceHistory[1]!,
            items: opaqueItems,
            futureTurn: 'keep',
          },
        ] as unknown as SessionHistoryInput[],
      });
      harness.targetDoc.sessionData.snapshots.copyFrom.mockImplementation((snapshot, history) =>
        doc.sessionData.snapshots.copyFrom(snapshot, history as never)
      );
      harness.targetDoc.applyAcpRuntimeConfigPatch.mockImplementation((...args) =>
        doc.applyAcpRuntimeConfigPatch(...args)
      );
      let setupRow: LoroMap | undefined;
      if (kind === 'worktree') {
        const create = harness.sessionManager.createSession.getMockImplementation();
        if (!create) throw new Error('Missing createSession implementation');
        harness.sessionManager.createSession.mockImplementation(async (...args) => {
          const result = await create(...args);
          const recorder = createWorktreeScriptHistoryRecorder({
            sessionDoc: doc,
            sessionId: targetSessionId,
            phase: 'setup',
            logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
            backend: await createSessionBackend(doc, { historyBackend: 'loro' }),
          });
          await recorder.onStart?.({
            phase: 'setup',
            shell: 'bash',
            displayCommand: 'echo synthetic',
            command: 'bash',
            args: [],
            workdir: '/synthetic',
          });
          setupRow = loro.getList('history').get(0) as LoroMap;
          return result;
        });
      }
      const settled = Promise.withResolvers<void>();
      const clear = harness.forkOperationStore.clear.getMockImplementation();
      if (!clear) throw new Error('Fork harness must provide marker cleanup');
      harness.forkOperationStore.clear.mockImplementation(async (id) => {
        await clear(id);
        settled.resolve();
      });
      try {
        const result = await harness.service.fork({
          ...forkSpec,
          ...(kind === 'worktree' ? { targetContext: { kind: 'new-worktree' as const } } : {}),
        });
        expect(result.success).toBe(true);
        if (kind === 'worktree') {
          await vi.runAllTimersAsync();
          await settled.promise;
        }
        expect(await harness.repo.getDocMeta(getSessionRoomId(targetSessionId))).toMatchObject({
          title: 'Original',
          acpSessionId: 'acp-target',
          status: SessionStatusFactory.idle(),
        });
        const stored = loro.getList('history').toJSON();
        expect(stored.map((row) => row.id)).toEqual([
          'user-1',
          'assistant-1',
          `session-fork-origin:${targetSessionId}`,
          ...(setupRow ? [setupRow.get('id')] : []),
        ]);
        if (setupRow) {
          expect((loro.getList('history').get(3) as LoroMap).id).toBe(setupRow.id);
          expect(stored[3].items[0].type).toBe('worktree_script');
        }
        expect(stored[2].items).toEqual([
          {
            type: 'system_notice',
            name: 'session_fork_origin',
            meta: { sourceSessionId, sourceTurnId: 'assistant-1', sourceTitle: 'Original' },
          },
        ]);
        expect(stored[1].items).toEqual(opaqueItems);
        expect(stored[1].futureTurn).toBe('keep');
        if (origin !== 'imported') {
          expect(doc.mirror?.getState().acpRuntimeConfig?.modelId).toBeUndefined();
        }
        if (origin === 'imported') {
          expect(doc.mirror?.getState().acpRuntimeConfig).toMatchObject({
            modelId: 'imported-model',
            acpSessionId: 'acp-target',
            basedOnUserTurnId: 'user-1',
          });
          expect(harness.sessionManager.createSession).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ forkSessionId: 'acp-source' })
          );
        }
        expect(harness.targetDoc.getForkOperation()).toBeUndefined();
        expect(harness.sessionManager.terminateSession).not.toHaveBeenCalled();
      } finally {
        doc.mirror?.dispose();
        vi.useRealTimers();
      }
    }
  );

  it('commits after local persistence without requiring a cloud sync acknowledgement', async () => {
    const harness = createForkHarness();

    const result = await harness.service.fork(forkSpec);

    expect(result.success).toBe(true);
    expect(harness.persistPendingChanges.mock.calls.map(([reason]) => reason)).toEqual([
      'session-fork-prepare',
      'session-fork-commit',
    ]);
    expect(harness.targetDoc.waitUntilSynced).not.toHaveBeenCalled();
    expect(harness.sessionManager.terminateSession).not.toHaveBeenCalled();
  });

  it('retains workflow attribution and rolls back a shared fork when its grant is revoked after preparation', async () => {
    const principal = 'plugin-workflow:example:installation';
    for (const revokeAfterPrepare of [false, true]) {
      const h = createForkHarness(undefined, {
        sourceMeta: { agentRoleId: 'role' as SessionMeta['agentRoleId'] },
      });
      const room = getSessionRoomId(targetSessionId);
      const result = await h.service.fork({
        ...forkSpec,
        requestedByUserId: principal,
        executionRequesterUserId: principal,
        authorizeWorkflow: async () => {
          if (
            revokeAfterPrepare &&
            ((await h.repo.getDocMeta(room)) as Partial<SessionMeta> | undefined)?.userId ===
              principal
          )
            throw Error('Grant revoked');
        },
      });
      expect(result.success).toBe(!revokeAfterPrepare);
      const target = await h.repo.getDocMeta(room);
      if (revokeAfterPrepare) expect(target).toBeUndefined();
      else
        expect(target).toMatchObject({
          userId: principal,
          agentRoleId: 'role',
          acpSessionId: expect.any(String),
        });
    }
  });
  it('runs an encrypted member fork as the verified signer while the member account owns it', async () => {
    const harness = createForkHarness();

    const result = await harness.service.fork({
      ...forkSpec,
      requestedByUserId: 'member-account',
      executionRequesterUserId: 'e2ee-member:aa',
    });

    expect(result.success).toBe(true);
    expect(harness.repo.upsertDocMeta).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      expect.objectContaining({ userId: 'member-account' })
    );
    expect(harness.sessionManager.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ requesterUserId: 'e2ee-member:aa' }),
      expect.any(Object)
    );
    expect(harness.userResolver.resolve).toHaveBeenCalledWith('e2ee-member:aa');
    expect(harness.userResolver.resolve).not.toHaveBeenCalledWith('member-account');
  });

  it('persists a side-panel placement without changing workspace ownership', async () => {
    const harness = createForkHarness();

    const result = await harness.service.fork({
      ...forkSpec,
      targetPlacement: 'side-panel',
    });

    expect(result.success).toBe(true);
    expect(harness.repo.upsertDocMeta).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      expect.objectContaining({
        parentSessionId: sourceSessionId,
        childSessionPlacement: 'side-panel',
      })
    );
    expect(harness.sessionManager.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ parentSessionId: sourceSessionId }),
      expect.any(Object)
    );
  });

  it('defers ACP spawn via pendingAcpFork when forking through a persisted ACP turn boundary', async () => {
    const harness = createForkHarness(undefined, {
      sourceBusy: true,
      supportsActiveTurnFork: true,
      sourceHistory: [
        sourceHistory[0]!,
        {
          ...sourceHistory[1]!,
          acpTurnId: 'turn-previous-answer',
        },
      ],
    });

    const result = await harness.service.fork(forkSpec);

    expect(result).toMatchObject({ success: true, disposition: 'completed' });
    expect(harness.sessionManager.createSession).not.toHaveBeenCalled();
    expect(harness.userResolver.resolve).not.toHaveBeenCalled();
    expect(await harness.repo.getDocMeta(getSessionRoomId(targetSessionId))).toMatchObject({
      status: SessionStatusFactory.idle(),
      pendingAcpFork: {
        sourceAcpSessionId: 'acp-source',
        forkSessionTurnId: 'turn-previous-answer',
      },
    });
    expect(harness.targetDoc.sessionData.snapshots.copyFrom).toHaveBeenCalledTimes(1);
    expect(harness.persistPendingChanges.mock.calls.map(([reason]) => reason)).toEqual([
      'session-fork-commit',
    ]);
  });

  it('defers worktree ACP spawn to first turn while preparing the worktree at captured HEAD', async () => {
    const capturedHead = 'c'.repeat(40);
    const markerCleared = createDeferred<void>();
    const harness = createForkHarness(undefined, {
      supportsActiveTurnFork: true,
      worktree: { dirty: false, headSha: capturedHead },
      sourceHistory: [
        sourceHistory[0]!,
        {
          ...sourceHistory[1]!,
          acpTurnId: 'turn-worktree-1',
        },
      ],
    });
    const baseClear = harness.forkOperationStore.clear.getMockImplementation()!;
    harness.forkOperationStore.clear.mockImplementation(async (id: SessionId) => {
      await baseClear(id);
      markerCleared.resolve();
    });

    const result = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree' },
    });

    expect(result).toMatchObject({ success: true, disposition: 'accepted' });
    await markerCleared.promise;
    expect(harness.sessionManager.prepareForkWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreeStartPoint: capturedHead,
        deferWorktreeMetaPersistence: true,
      })
    );
    expect(harness.sessionManager.createSession).not.toHaveBeenCalled();
    expect(await harness.repo.getDocMeta(getSessionRoomId(targetSessionId))).toMatchObject({
      status: SessionStatusFactory.idle(),
      branchName: 'lody/target-session',
      pendingAcpFork: {
        sourceAcpSessionId: 'acp-source',
        forkSessionTurnId: 'turn-worktree-1',
      },
    });
    expect(harness.markers).toEqual([]);
  });

  it('re-forks an unmaterialized deferred fork clamped to its floor turn boundary', async () => {
    const harness = createForkHarness(undefined, {
      sourceMeta: {
        acpSessionId: undefined,
        pendingAcpFork: {
          sourceAcpSessionId: 'acp-grandparent' as never,
          forkSessionTurnId: 'turn-floor-9',
        },
      },
      supportsActiveTurnFork: true,
    });

    const result = await harness.service.fork(forkSpec);

    expect(result).toMatchObject({ success: true, disposition: 'completed' });
    expect(harness.sessionManager.createSession).not.toHaveBeenCalled();
    expect(await harness.repo.getDocMeta(getSessionRoomId(targetSessionId))).toMatchObject({
      pendingAcpFork: {
        sourceAcpSessionId: 'acp-grandparent',
        forkSessionTurnId: 'turn-floor-9',
      },
    });
  });

  it('overlaps history import with eager ACP session creation and cancels ACP early on import failure', async () => {
    const createGate = createDeferred<void>();
    const importStarted = createDeferred<void>();
    const harness = createForkHarness(undefined, {
      createSessionGate: createGate.promise,
    });
    const originalCopy = harness.targetDoc.sessionData.snapshots.copyFrom;
    harness.targetDoc.sessionData.snapshots.copyFrom = vi.fn(async (snapshot, history) => {
      importStarted.resolve();
      return await originalCopy(snapshot, history);
    });

    const forkPromise = harness.service.fork(forkSpec);
    await importStarted.promise;
    // History import began while createSession is still blocked on createGate.
    expect(harness.sessionManager.createSession).toHaveBeenCalledTimes(1);
    createGate.resolve();

    const result = await forkPromise;
    expect(result).toMatchObject({ success: true, disposition: 'completed' });
    expect(harness.persistPendingChanges.mock.calls.map(([reason]) => reason)).toEqual([
      'session-fork-prepare',
      'session-fork-commit',
    ]);

    // Early cancellation when local history import rejects while ACP spawn is pending.
    const stuckCreateGate = createDeferred<void>();
    const cancelHarness = createForkHarness(undefined, {
      createSessionGate: stuckCreateGate.promise,
    });
    cancelHarness.sessionManager.requestSessionTerminate.mockImplementation(async () => {
      stuckCreateGate.resolve();
      return 'terminated';
    });
    cancelHarness.targetDoc.sessionData.snapshots.copyFrom = vi.fn(async () => {
      throw new Error('disk full');
    });

    const failed = await cancelHarness.service.fork(forkSpec);
    expect(failed.success).toBe(false);
    if (!failed.success) expect(failed.error?.code).toBe('TARGET_WRITE_FAILED');
    expect(cancelHarness.sessionManager.requestSessionTerminate).toHaveBeenCalledWith(
      targetSessionId,
      true
    );
  });

  it('forks an older completed assistant turn through its persisted ACP turn id', async () => {
    const historicalSource: SessionHistoryInput[] = [
      {
        ...sourceHistory[0]!,
      },
      {
        ...sourceHistory[1]!,
        acpTurnId: 'turn-answer-1',
      },
      {
        id: 'assistant-2',
        timestamp: '2026-07-27T00:00:02.000Z',
        role: 'assistant',
        items: [{ type: 'text', text: 'later' }],
        fileDiff: [],
        finished: true,
        read: true,
      },
    ];
    const harness = createForkHarness(undefined, { sourceHistory: historicalSource });

    const result = await harness.service.fork(forkSpec);

    expect(result.success).toBe(true);
    expect(harness.sessionManager.createSession).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        forkSessionId: 'acp-source',
        forkSessionTurnId: 'turn-answer-1',
      })
    );
  });

  it('keeps the busy rejection for agents without active-turn fork points', async () => {
    const harness = createForkHarness(undefined, {
      sourceBusy: true,
      supportsActiveTurnFork: false,
    });

    const result = await harness.service.fork(forkSpec);

    expect(result).toMatchObject({
      success: false,
      error: { code: 'SOURCE_SESSION_BUSY' },
    });
    expect(harness.sessionManager.createSession).not.toHaveBeenCalled();
  });

  it('does not start ACP when the target cannot be prepared durably', async () => {
    const harness = createForkHarness('session-fork-prepare');

    const result = await harness.service.fork(forkSpec);

    expect(result).toMatchObject({
      success: false,
      error: { code: 'TARGET_WRITE_FAILED' },
    });
    expect(harness.sessionManager.createSession).not.toHaveBeenCalled();
    expect(harness.repo.deleteDoc).toHaveBeenCalledTimes(1);
    expect(harness.persistPendingChanges).toHaveBeenLastCalledWith('session-fork-rollback');
  });

  it('compensates the ACP fork when the final durable commit fails', async () => {
    const harness = createForkHarness('session-fork-commit');

    const result = await harness.service.fork(forkSpec);

    expect(result).toMatchObject({
      success: false,
      error: { code: 'TARGET_WRITE_FAILED' },
    });
    expect(harness.sessionManager.createSession).toHaveBeenCalledTimes(1);
    expect(harness.sessionManager.terminateSession).toHaveBeenCalledWith(targetSessionId, true);
    expect(harness.repo.deleteDoc).toHaveBeenCalledTimes(1);
    expect(harness.persistPendingChanges).toHaveBeenLastCalledWith('session-fork-rollback');
  });

  it('requires confirmation for a dirty source without creating or reserving the target', async () => {
    const harness = createForkHarness(undefined, {
      worktree: { dirty: true, headSha: 'a'.repeat(40) },
    });

    const result = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree' },
    });

    expect(result).toMatchObject({
      success: false,
      disposition: 'confirmation-required',
      reason: 'SOURCE_WORKTREE_DIRTY',
    });
    expect(harness.workspaceDocument.getOrCreateSessionDoc.mock.calls.map(([id]) => id)).toEqual([
      sourceSessionId,
    ]);
    expect(harness.workspaceDocument.readSessionDocTransiently).not.toHaveBeenCalled();
    expect(await harness.repo.getDocMeta(getSessionRoomId(targetSessionId))).toBeUndefined();
    expect(harness.targetDoc.setForkOperation).not.toHaveBeenCalled();
    expect(harness.sessionManager.createSession).not.toHaveBeenCalled();
    expect(harness.logger.debug).toHaveBeenCalledWith(
      expect.stringContaining(
        `source=${sourceSessionId} target=${targetSessionId} outcome=confirmation-required`
      )
    );
  });

  it('completes a dirty-source worktree fork on confirmation retry without leaving orphans', async () => {
    const harness = createForkHarness(undefined, {
      worktree: { dirty: true, headSha: 'a'.repeat(40) },
    });
    const worktreeSpec = { ...forkSpec, targetContext: { kind: 'new-worktree' as const } };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await harness.service.fork(worktreeSpec)).toMatchObject({
        success: false,
        disposition: 'confirmation-required',
      });
    }
    expect(harness.workspaceDocument.getOrCreateSessionDoc.mock.calls.map(([id]) => id)).toEqual([
      sourceSessionId,
      sourceSessionId,
    ]);

    const retry = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree', acknowledgeDirtySource: true },
    });
    expect(retry).toMatchObject({ success: true, disposition: 'accepted' });
    await vi.waitFor(() =>
      expect(harness.persistPendingChanges).toHaveBeenCalledWith('session-fork-commit')
    );
    await vi.waitFor(() => expect(harness.markers).toEqual([]));
    expect(harness.repo.upsertDocMeta).toHaveBeenCalledWith(
      getSessionRoomId(targetSessionId),
      expect.objectContaining({
        id: targetSessionId,
        acpSessionId: 'acp-target',
      })
    );
    expect(harness.targetDoc.setForkOperation).toHaveBeenLastCalledWith(undefined);
    expect(harness.forkOperationStore.record).toHaveBeenCalledWith(
      expect.objectContaining({
        targetSessionId,
        operationId: `session-fork:${targetSessionId}`,
      })
    );
    expect(harness.logger.debug).toHaveBeenCalledWith(
      expect.stringContaining(`outcome=accepted operationId=session-fork:${targetSessionId}`)
    );
  });

  it('adopts an empty orphan target document on confirmation retry', async () => {
    const harness = createForkHarness(undefined, {
      worktree: { dirty: true, headSha: 'b'.repeat(40) },
      targetDocMetaRecord: { meta: {}, deleted: false },
    });

    const result = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree', acknowledgeDirtySource: true },
    });

    expect(result).toMatchObject({ success: true, disposition: 'accepted' });
    expect(harness.workspaceDocument.readSessionDocTransiently).toHaveBeenCalledWith(
      targetSessionId,
      expect.any(Function),
      { remoteSyncTimeoutMs: 0 }
    );
    await vi.waitFor(() =>
      expect(harness.persistPendingChanges).toHaveBeenCalledWith('session-fork-commit')
    );
    await vi.waitFor(() => expect(harness.markers).toEqual([]));
    expect(harness.repo.upsertDocMeta).toHaveBeenCalledWith(
      getSessionRoomId(targetSessionId),
      expect.objectContaining({
        id: targetSessionId,
        acpSessionId: 'acp-target',
      })
    );
    expect(harness.targetDoc.setForkOperation).toHaveBeenLastCalledWith(undefined);
  });

  it('still rejects a real target session collision', async () => {
    const harness = createForkHarness(undefined, {
      worktree: { dirty: false, headSha: 'a'.repeat(40) },
      targetDocMetaRecord: {
        meta: { id: targetSessionId, title: 'Existing session' },
        deleted: false,
      },
    });

    const result = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree' },
    });

    expect(result).toMatchObject({
      success: false,
      error: { code: 'TARGET_SESSION_CONFLICT', message: 'Target session id already exists.' },
    });
    expect(harness.targetDoc.setForkOperation).not.toHaveBeenCalled();
    expect(harness.sessionManager.createSession).not.toHaveBeenCalled();
    expect(harness.forkOperationStore.record).not.toHaveBeenCalled();
    expect(harness.workspaceDocument.getOrCreateSessionDoc.mock.calls.map(([id]) => id)).toEqual([
      sourceSessionId,
    ]);
    expect(harness.workspaceDocument.readSessionDocTransiently).toHaveBeenCalledTimes(1);
  });

  it('rejects a target document that already has history instead of adopting it', async () => {
    const harness = createForkHarness(undefined, {
      worktree: { dirty: false, headSha: 'a'.repeat(40) },
      targetDocMetaRecord: { meta: {}, deleted: false },
      targetHistory: sourceHistory,
    });

    const result = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree' },
    });

    expect(result).toMatchObject({
      success: false,
      error: { code: 'TARGET_SESSION_CONFLICT' },
    });
    expect(harness.targetDoc.setForkOperation).not.toHaveBeenCalled();
    expect(harness.forkOperationStore.record).not.toHaveBeenCalled();
  });

  it('rejects an existing fork operation reserved by another fork spec', async () => {
    const operation = {
      id: `session-fork:${targetSessionId}`,
      sourceSessionId,
      sourceTurnId: 'different-turn',
      requestedByUserId: 'user-1',
      targetContext: 'new-worktree' as const,
      capturedHeadSha: 'a'.repeat(40),
      state: 'preparing' as const,
      phase: 'preparing-worktree' as const,
      createdAt: '2026-08-16T00:00:00.000Z',
      updatedAt: '2026-08-16T00:00:00.000Z',
    };
    const harness = createForkHarness(undefined, {
      worktree: { dirty: false, headSha: 'a'.repeat(40) },
      targetDocMetaRecord: { meta: {}, deleted: false },
      forkOperation: operation,
    });

    const result = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree' },
    });

    expect(result).toMatchObject({
      success: false,
      error: {
        code: 'TARGET_SESSION_CONFLICT',
        message: 'Target session id is already reserved by another fork.',
      },
    });
    expect(harness.targetDoc.setForkOperation).not.toHaveBeenCalled();
    expect(harness.forkOperationStore.record).not.toHaveBeenCalled();
  });

  it('returns the existing operation for a same-spec worktree fork retry', async () => {
    const operation = {
      id: `session-fork:${targetSessionId}`,
      sourceSessionId,
      sourceTurnId: 'assistant-1',
      requestedByUserId: 'user-1',
      targetContext: 'new-worktree' as const,
      capturedHeadSha: 'a'.repeat(40),
      state: 'preparing' as const,
      phase: 'preparing-worktree' as const,
      createdAt: '2026-08-16T00:00:00.000Z',
      updatedAt: '2026-08-16T00:00:00.000Z',
    };
    const harness = createForkHarness(undefined, {
      worktree: { dirty: false, headSha: 'a'.repeat(40) },
      targetDocMetaRecord: { meta: {}, deleted: false },
      forkOperation: operation,
    });

    const result = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree' },
    });

    expect(result).toMatchObject({
      success: true,
      disposition: 'accepted',
      operationId: `session-fork:${targetSessionId}`,
    });
    expect(harness.workspaceDocument.getOrCreateSessionDoc.mock.calls.map(([id]) => id)).toEqual([
      sourceSessionId,
    ]);
    expect(harness.forkOperationStore.record).not.toHaveBeenCalled();
  });

  it('keeps the fork snapshot alive while the source unloads during worktree creation', async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<void>();
    const harness = createForkHarness(undefined, {
      worktree: { dirty: false, headSha: 'a'.repeat(40) },
    });
    harness.sessionManager.createSession.mockImplementation(async () => {
      entered.resolve();
      await gate.promise;
    });
    const finish = harness.targetDoc.setForkOperation;
    finish.mockImplementation((value) => {
      if (value === undefined) completed.resolve();
    });
    const copied: string[] = [];
    const target = createLoroSessionData({
      sessionId: targetSessionId,
      doc: new LoroDoc(),
    });
    harness.targetDoc.sessionData.snapshots.copyFrom = async (snapshot, history) => {
      const result = await target.snapshots.copyFrom(snapshot, history);
      copied.push(...(await target.history.readAll()).map((t) => t.id));
      return result;
    };
    const result = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree' },
    });
    expect(result.success).toBe(true);
    await entered.promise;
    harness.sourceDoc.sessionData.dispose();
    gate.resolve();
    await completed.promise;
    expect(copied).toContain('assistant-1');
    expect(harness.targetDoc.setForkOperation).toHaveBeenLastCalledWith(undefined);
  });

  it('accepts durably before creating an independent worktree from captured HEAD', async () => {
    const capturedHead = 'b'.repeat(40);
    const selectedMcpServerId = 'mcp-server-1' as McpServerId;
    const harness = createForkHarness(undefined, {
      worktree: { dirty: true, headSha: capturedHead },
      sourceHistory: [
        {
          ...sourceHistory[0]!,
          inputConfig: {
            prompt: 'hello',
            cliType: 'builtin',
            agentType: 'codex',
            mcpServerIds: [selectedMcpServerId],
          },
        },
        sourceHistory[1]!,
      ],
    });

    const result = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree', acknowledgeDirtySource: true },
    });

    expect(result).toMatchObject({
      success: true,
      disposition: 'accepted',
      operationId: `session-fork:${targetSessionId}`,
    });
    expect(harness.persistPendingChanges).toHaveBeenCalledWith('session-fork-prepare');
    expect(harness.targetDoc.setForkOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        capturedHeadSha: capturedHead,
        sourceWasDirty: true,
        state: 'preparing',
      })
    );
    expect(harness.sessionManager.createSession).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(harness.sessionManager.createSession).toHaveBeenCalledTimes(1));
    expect(harness.sessionManager.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreeStartPoint: capturedHead,
        deferWorktreeMetaPersistence: true,
        workdir: '/source/project-root',
        project: expect.objectContaining({ kind: 'local', useWorktree: true }),
        mcpServerIds: [selectedMcpServerId],
      }),
      expect.objectContaining({ forkSessionId: 'acp-source' })
    );
    expect(harness.sessionManager.createSession.mock.calls[0]?.[0]).not.toHaveProperty(
      'parentSessionId'
    );
    await vi.waitFor(() =>
      expect(harness.persistPendingChanges).toHaveBeenCalledWith('session-fork-commit')
    );
    expect(harness.targetDoc.sessionData.snapshots.copyFrom).toHaveBeenCalledTimes(1);
    expect(harness.targetDoc.setForkOperation).toHaveBeenLastCalledWith(undefined);
    // The recovery marker lives exactly as long as the durable preparing operation.
    expect(harness.forkOperationStore.record).toHaveBeenCalledWith(
      expect.objectContaining({
        targetSessionId,
        operationId: `session-fork:${targetSessionId}`,
      })
    );
    // The saga back-fills the real branch name once git answers.
    await vi.waitFor(() =>
      expect(harness.forkOperationStore.record).toHaveBeenCalledWith(
        expect.objectContaining({ branchName: 'lody/target-session' })
      )
    );
    await vi.waitFor(() => expect(harness.markers).toEqual([]));
  });

  it.each(['throw', 'reject'] as const)(
    'keeps a committed worktree fork when model summary publication %s fails',
    async (failure) => {
      const harness = createForkHarness(undefined, {
        worktree: { dirty: false, headSha: 'a'.repeat(40) },
      });
      const finished = Promise.withResolvers<void>();
      harness.logger.warn.mockImplementation(() => finished.resolve());
      harness.targetDoc.syncModelSummary.mockImplementation(() => {
        if (failure === 'throw') throw new Error('projection unavailable');
        return Promise.reject(new Error('projection unavailable'));
      });
      const result = await harness.service.fork({
        ...forkSpec,
        targetContext: { kind: 'new-worktree' },
      });
      expect(result.success).toBe(true);
      await finished.promise;
      expect(harness.targetDoc.getForkOperation()).toBeUndefined();
      expect(harness.markers).toEqual([]);
      expect(harness.repo.upsertDocMeta).toHaveBeenCalledWith(
        getSessionRoomId(targetSessionId),
        expect.objectContaining({ acpSessionId: 'acp-target' })
      );
      expect(harness.persistPendingChanges.mock.calls.map(([reason]) => reason)).toEqual([
        'session-fork-prepare',
        'session-fork-commit',
      ]);
      expect(harness.sessionManager.terminateSession).not.toHaveBeenCalled();
      expect(harness.sessionManager.cleanupForkWorktree).not.toHaveBeenCalled();
    }
  );

  it('fails closed when the fork operation store cannot record the operation', async () => {
    const harness = createForkHarness(undefined, {
      worktree: { dirty: false, headSha: 'a'.repeat(40) },
      storeRecordFails: true,
    });

    const result = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree' },
    });

    expect(result).toMatchObject({
      success: false,
      error: { code: 'TARGET_WRITE_FAILED' },
    });
    expect(harness.targetDoc.setForkOperation).not.toHaveBeenCalled();
    expect(harness.sessionManager.createSession).not.toHaveBeenCalled();
    expect(harness.markers).toEqual([]);
  });

  it('clears the recovery marker when the prepare persist fails', async () => {
    const harness = createForkHarness('session-fork-prepare', {
      worktree: { dirty: false, headSha: 'a'.repeat(40) },
    });

    const result = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree' },
    });

    expect(result).toMatchObject({
      success: false,
      error: { code: 'TARGET_WRITE_FAILED' },
    });
    expect(harness.markers).toEqual([]);
  });
});

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('SessionForkService fork operation recovery', () => {
  const cleanupPayload: SessionForkOperationCleanup = {
    project: { kind: 'local', localProjectId: 'local-project-1' as never },
    branch: 'main',
    workdir: '/source/project-root',
    requesterUserId: 'user-1',
    agentConfigId,
    cliType: 'builtin',
    agentType: 'codex',
  };
  const preparingOperation = {
    id: `session-fork:${targetSessionId}`,
    sourceSessionId,
    sourceTurnId: 'assistant-1',
    requestedByUserId: 'user-1',
    targetContext: 'new-worktree' as const,
    capturedHeadSha: 'a'.repeat(40),
    state: 'preparing' as const,
    phase: 'preparing-worktree' as const,
    createdAt: '2026-08-16T00:00:00.000Z',
    updatedAt: '2026-08-16T00:00:00.000Z',
  };
  const staleMarker: SessionForkOperationMarker = {
    version: 1,
    workspaceId: 'workspace-1',
    machineId,
    targetSessionId,
    operationId: preparingOperation.id,
    createdAt: preparingOperation.createdAt,
    title: 'Original',
    branchName: 'lody/target-ses',
    cleanup: cleanupPayload,
  };
  const forkOriginNotice = {
    id: `session-fork-origin:${targetSessionId}`,
    timestamp: '2026-08-16T00:01:00.000Z',
    role: 'system',
    items: [
      {
        type: 'system_notice',
        name: 'session_fork_origin',
        meta: { sourceSessionId, sourceTurnId: 'assistant-1', sourceTitle: 'Original' },
      },
    ],
    fileDiff: [],
    finished: true,
    read: true,
  } as SessionHistoryInput;

  it('recovers an interrupted worktree fork without opening unrelated session docs', async () => {
    const harness = createForkHarness(undefined, {
      forkOperation: preparingOperation,
      // Even a durable acpSessionId in the meta record must not count as
      // completion — its write is not flush-atomic with the doc's history.
      targetDocMetaRecord: {
        meta: { acpSessionId: 'acp-target', status: SessionStatusFactory.idle() },
      },
      markers: [staleMarker],
      aliveRoomIds: [
        getSessionRoomId(targetSessionId),
        getSessionRoomId('old-session-1' as SessionId),
        getSessionRoomId('old-session-2' as SessionId),
      ],
    });

    await harness.service.recoverPendingForks();

    // Compensation is built from the marker payload — the source doc is never opened.
    expect(harness.sessionManager.cleanupForkWorktree).toHaveBeenCalledTimes(1);
    expect(harness.sessionManager.cleanupForkWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: targetSessionId,
        project: cleanupPayload.project,
        branch: 'main',
        workdir: '/source/project-root',
      })
    );
    expect(harness.sessionManager.terminateSession).not.toHaveBeenCalled();
    expect(harness.targetDoc.setForkOperation).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'failed' })
    );
    expect(harness.persistPendingChanges).toHaveBeenCalledWith('session-fork-rollback');
    expect(harness.markers).toEqual([]);
    // The point of the store: discovery never opens docs it was not pointed at.
    expect(harness.workspaceDocument.getOrCreateSessionDoc.mock.calls.map(([id]) => id)).toEqual([
      targetSessionId,
    ]);
    // And it never tears down manager-cached docs out from under other holders.
    expect(harness.workspaceDocument.cleanSessionDoc).not.toHaveBeenCalled();
    expect(harness.workspaceDocument.unloadDocRoom).not.toHaveBeenCalled();
  });

  it('recovers even when the marker createdAt is unparseable', async () => {
    const harness = createForkHarness(undefined, {
      forkOperation: preparingOperation,
      markers: [{ ...staleMarker, createdAt: 'not-a-date' }],
      aliveRoomIds: [getSessionRoomId(targetSessionId)],
    });

    await harness.service.recoverPendingForks();

    expect(harness.sessionManager.cleanupForkWorktree).toHaveBeenCalledTimes(1);
    expect(harness.markers).toEqual([]);
  });

  it('treats a cleared flag with a landed origin notice as complete', async () => {
    const harness = createForkHarness(undefined, {
      forkOperation: undefined,
      targetHistory: [forkOriginNotice],
      targetDocMetaRecord: {
        meta: { acpSessionId: 'acp-target', status: SessionStatusFactory.idle() },
      },
      markers: [staleMarker],
      aliveRoomIds: [getSessionRoomId(targetSessionId)],
    });

    await harness.service.recoverPendingForks();

    expect(harness.sessionManager.cleanupForkWorktree).not.toHaveBeenCalled();
    expect(harness.targetDoc.setForkOperation).not.toHaveBeenCalled();
    expect(harness.repo.upsertDocMeta).not.toHaveBeenCalled();
    expect(harness.persistPendingChanges).not.toHaveBeenCalled();
    expect(harness.markers).toEqual([]);
  });

  it('clears a stale preparing flag when the cloned history already landed', async () => {
    const harness = createForkHarness(undefined, {
      forkOperation: preparingOperation,
      targetHistory: [forkOriginNotice],
      targetDocMetaRecord: {
        meta: { acpSessionId: 'acp-target', status: SessionStatusFactory.idle() },
      },
      markers: [staleMarker],
      aliveRoomIds: [getSessionRoomId(targetSessionId)],
    });

    await harness.service.recoverPendingForks();

    // The worktree belongs to a visible session — clear the flag, never the worktree.
    expect(harness.sessionManager.cleanupForkWorktree).not.toHaveBeenCalled();
    expect(harness.repo.upsertDocMeta).not.toHaveBeenCalled();
    expect(harness.targetDoc.setForkOperation).toHaveBeenLastCalledWith(undefined);
    expect(harness.persistPendingChanges).toHaveBeenCalledWith('session-fork-commit');
    expect(harness.markers).toEqual([]);
  });

  it('republishes meta from the marker when the doc landed but meta was never published', async () => {
    const harness = createForkHarness(undefined, {
      forkOperation: preparingOperation,
      targetHistory: [forkOriginNotice],
      markers: [staleMarker],
      aliveRoomIds: [getSessionRoomId(targetSessionId)],
    });

    await harness.service.recoverPendingForks();

    expect(harness.sessionManager.cleanupForkWorktree).not.toHaveBeenCalled();
    expect(harness.repo.upsertDocMeta).toHaveBeenCalledTimes(1);
    const republished = harness.repo.upsertDocMeta.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(republished).toMatchObject({
      id: targetSessionId,
      machineId,
      title: 'Original',
      branchName: 'lody/target-ses',
      userId: 'user-1',
      isWorktree: true,
    });
    // Unrecoverable in the repair: the next prompt starts a fresh ACP session.
    expect(republished.acpSessionId).toBeUndefined();
    expect(harness.targetDoc.setForkOperation).toHaveBeenLastCalledWith(undefined);
    expect(harness.persistPendingChanges).toHaveBeenCalledWith('session-fork-commit');
    expect(harness.markers).toEqual([]);
  });

  it('republishes meta even when the flag clear did land but meta did not', async () => {
    const harness = createForkHarness(undefined, {
      forkOperation: undefined,
      targetHistory: [forkOriginNotice],
      markers: [staleMarker],
      aliveRoomIds: [getSessionRoomId(targetSessionId)],
    });

    await harness.service.recoverPendingForks();

    expect(harness.repo.upsertDocMeta).toHaveBeenCalledTimes(1);
    expect(harness.targetDoc.setForkOperation).not.toHaveBeenCalled();
    expect(harness.persistPendingChanges).toHaveBeenCalledWith('session-fork-commit');
    expect(harness.markers).toEqual([]);
  });

  it('drops the marker without compensating when the prepare write never landed', async () => {
    const harness = createForkHarness(undefined, {
      markers: [staleMarker],
      aliveRoomIds: [getSessionRoomId(targetSessionId)],
    });

    await harness.service.recoverPendingForks();

    expect(harness.sessionManager.cleanupForkWorktree).not.toHaveBeenCalled();
    expect(harness.targetDoc.setForkOperation).not.toHaveBeenCalled();
    expect(harness.markers).toEqual([]);
  });

  it('drops the marker when the doc already holds a compensated failed receipt', async () => {
    const harness = createForkHarness(undefined, {
      forkOperation: { ...preparingOperation, state: 'failed' },
      markers: [staleMarker],
      aliveRoomIds: [getSessionRoomId(targetSessionId)],
    });

    await harness.service.recoverPendingForks();

    expect(harness.sessionManager.cleanupForkWorktree).not.toHaveBeenCalled();
    expect(harness.targetDoc.setForkOperation).not.toHaveBeenCalled();
    expect(harness.markers).toEqual([]);
  });

  it('clears the marker without opening a doc when the target room no longer exists', async () => {
    const harness = createForkHarness(undefined, {
      markers: [staleMarker],
      aliveRoomIds: [],
    });

    await harness.service.recoverPendingForks();

    expect(harness.workspaceDocument.getOrCreateSessionDoc).not.toHaveBeenCalled();
    expect(harness.sessionManager.cleanupForkWorktree).not.toHaveBeenCalled();
    expect(harness.markers).toEqual([]);
  });

  it('ignores markers from other machines or workspaces without deleting them', async () => {
    const harness = createForkHarness(undefined, {
      markers: [
        { ...staleMarker, targetSessionId: 'other-workspace-target', workspaceId: 'workspace-2' },
        { ...staleMarker, targetSessionId: 'other-machine-target', machineId: 'machine-2' },
      ],
      aliveRoomIds: [getSessionRoomId(targetSessionId)],
    });

    await harness.service.recoverPendingForks();

    expect(harness.workspaceDocument.getOrCreateSessionDoc).not.toHaveBeenCalled();
    expect(harness.markers).toHaveLength(2);
  });

  it('does not roll back a fork this process is currently running', async () => {
    const createSessionGate = createDeferred();
    const harness = createForkHarness(undefined, {
      worktree: { dirty: false, headSha: 'a'.repeat(40) },
      createSessionGate: createSessionGate.promise,
      aliveRoomIds: [getSessionRoomId(targetSessionId)],
    });

    const accepted = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree' },
    });
    expect(accepted).toMatchObject({ success: true, disposition: 'accepted' });
    await vi.waitFor(() => expect(harness.sessionManager.createSession).toHaveBeenCalled());

    // Recovery starts with the live saga mid-flight (blocked in createSession):
    // it must not terminate, compensate, or fail the operation.
    await harness.service.recoverPendingForks();
    expect(harness.sessionManager.cleanupForkWorktree).not.toHaveBeenCalled();
    expect(harness.sessionManager.terminateSession).not.toHaveBeenCalled();
    expect(harness.targetDoc.setForkOperation).not.toHaveBeenCalledWith(
      expect.objectContaining({ state: 'failed' })
    );
    expect(harness.markers).toHaveLength(1);

    createSessionGate.resolve();
    await vi.waitFor(() =>
      expect(harness.persistPendingChanges).toHaveBeenCalledWith('session-fork-commit')
    );
    await vi.waitFor(() => expect(harness.markers).toEqual([]));
  });

  it('ignores a stale listing snapshot after a same-target retry rewrites the marker', async () => {
    const listGate = createDeferred();
    const createSessionGate = createDeferred();
    const harness = createForkHarness(undefined, {
      worktree: { dirty: false, headSha: 'a'.repeat(40) },
      markers: [staleMarker],
      storeListGate: listGate.promise,
      createSessionGate: createSessionGate.promise,
      aliveRoomIds: [getSessionRoomId(targetSessionId)],
    });

    // Recovery captures its listing snapshot (the crashed attempt's marker) and
    // parks on the gate; the client's same-target retry then lands first.
    const recovery = harness.service.recoverPendingForks();
    const accepted = await harness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-worktree' },
    });
    expect(accepted).toMatchObject({ success: true, disposition: 'accepted' });
    await vi.waitFor(() => expect(harness.sessionManager.createSession).toHaveBeenCalled());

    listGate.resolve();
    await recovery;

    expect(harness.sessionManager.cleanupForkWorktree).not.toHaveBeenCalled();
    expect(harness.sessionManager.terminateSession).not.toHaveBeenCalled();
    expect(harness.targetDoc.setForkOperation).not.toHaveBeenCalledWith(
      expect.objectContaining({ state: 'failed' })
    );
    expect(harness.markers).toHaveLength(1);

    createSessionGate.resolve();
    await vi.waitFor(() =>
      expect(harness.persistPendingChanges).toHaveBeenCalledWith('session-fork-commit')
    );
    await vi.waitFor(() => expect(harness.markers).toEqual([]));
  });

  it('republishes pendingAcpFork from marker when a deferred worktree fork crashes before meta publish', async () => {
    const deferredMarker: SessionForkOperationMarker = {
      ...staleMarker,
      branchName: 'lody/repaired-branch',
      pendingAcpFork: {
        sourceAcpSessionId: 'acp-source' as never,
        forkSessionTurnId: 'turn-deferred-3',
      },
    };
    const harness = createForkHarness(undefined, {
      forkOperation: preparingOperation,
      targetHistory: [forkOriginNotice],
      targetDocMetaRecord: undefined,
      markers: [deferredMarker],
      aliveRoomIds: [getSessionRoomId(targetSessionId)],
    });

    await harness.service.recoverPendingForks();

    expect(harness.sessionManager.cleanupForkWorktree).not.toHaveBeenCalled();
    expect(harness.targetDoc.setForkOperation).toHaveBeenCalledWith(undefined);
    expect(await harness.repo.getDocMeta(getSessionRoomId(targetSessionId))).toMatchObject({
      branchName: 'lody/repaired-branch',
      pendingAcpFork: {
        sourceAcpSessionId: 'acp-source',
        forkSessionTurnId: 'turn-deferred-3',
      },
    });
    expect(harness.markers).toEqual([]);
  });
});

it('preserves direct local file payloads in a same-machine fork', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fork-local-'));
  const target = createLoroSessionData({ sessionId: targetSessionId, doc: new LoroDoc() });
  try {
    const source = path.join(root, 'input.txt');
    await writeFile(source, 'synthetic');
    const attachment = {
      type: 'local_attachment' as const,
      machineId,
      path: source,
      kind: 'file' as const,
      fileName: 'input.txt',
      mimeType: 'text/plain',
      sizeBytes: 9,
    };
    const history = structuredClone(sourceHistory);
    history[0]!.items = [attachment];
    history[0]!.inputConfig = { inputBlocks: [attachment] };
    const harness = createForkHarness(undefined, {
      sourceHistory: history,
    });
    harness.targetDoc.sessionData.snapshots.copyFrom = target.snapshots.copyFrom;
    expect((await harness.service.fork(forkSpec)).success).toBe(true);
    const inherited = (await target.history.readAll()).find((entry) => entry.id === 'user-1')!;
    expect(inherited.items).toEqual([attachment]);
    expect(inherited.inputConfig?.inputBlocks).toEqual([attachment]);
    expect(history[0]!.items).toEqual([attachment]);
  } finally {
    target.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  [
    'hydrated notice',
    {
      id: 'switch-notice-1',
      timestamp: '2026-07-27T00:00:02.000Z',
      role: 'system' as const,
      items: [
        {
          type: 'system_notice' as const,
          name: 'agent_switched' as const,
          meta: { toCliType: 'builtin' as const, toAgentType: 'claude' as const },
        },
      ],
      fileDiff: [],
      read: true,
    },
  ],
  [
    'unhydrated agent-switched placeholder id',
    {
      id: 'agent-switched:turn-user-1',
      timestamp: '2026-07-27T00:00:02.000Z',
      role: 'system' as const,
      items: [],
      fileDiff: [],
      read: true,
    },
  ],
])(
  'rejects forking an earlier turn followed by an agent switch (%s)',
  async (_label, switchEntry) => {
    const harness = createForkHarness(undefined, {
      sourceHistory: [...sourceHistory, switchEntry],
    });
    const result = await harness.service.fork(forkSpec);
    expect(result).toMatchObject({
      success: false,
      error: { code: 'SOURCE_TURN_NOT_FORKABLE' },
    });
  }
);

it('guards pendingAgentSwitchHandover before notice write without blocking later turns on a stale marker', async () => {
  const preNoticeBlocked = createForkHarness(undefined, {
    sourceMeta: {
      pendingAgentSwitchHandover: {
        triggerUserTurnId: 'user-2',
        acpSessionId: 'acp-switched',
        stage: 'committed',
      },
    },
    sourceHistory: [
      ...sourceHistory,
      {
        id: 'user-2',
        timestamp: '2026-07-27T00:00:02.000Z',
        role: 'user',
        items: [{ type: 'text', text: 'Switched turn' }],
        fileDiff: [],
        finished: true,
        read: true,
        status: 'pending',
      },
    ],
  });
  expect(await preNoticeBlocked.service.fork(forkSpec)).toMatchObject({
    success: false,
    error: { code: 'SOURCE_TURN_NOT_FORKABLE' },
  });

  const staleAllowed = createForkHarness(undefined, {
    sourceMeta: {
      pendingAgentSwitchHandover: {
        triggerUserTurnId: 'user-1',
        acpSessionId: 'acp-source',
        stage: 'committed',
      },
    },
  });
  expect(await staleAllowed.service.fork(forkSpec)).toMatchObject({ success: true });
});

it('forks non-worktree chat and local-directory sessions into standalone root sessions without parentSessionId or isWorktree', async () => {
  const chatHarness = createForkHarness(undefined, {
    sourceMeta: {
      project: undefined,
      repoFullName: undefined,
      isWorktree: undefined,
    },
  });
  const chatResult = await chatHarness.service.fork({
    ...forkSpec,
    targetContext: { kind: 'new-session' },
  });
  expect(chatResult).toMatchObject({ success: true, disposition: 'completed' });
  const chatMeta = (await chatHarness.repo.getDocMeta(getSessionRoomId(targetSessionId))) as
    | Record<string, unknown>
    | undefined;
  expect(chatMeta).toBeDefined();
  expect(chatMeta?.id).toBe(targetSessionId);
  expect(chatMeta?.project).toBeUndefined();
  expect(chatMeta?.parentSessionId).toBeUndefined();
  expect(chatMeta?.isWorktree).toBeUndefined();
  expect(chatMeta?.childSessionPlacement).toBeUndefined();

  const localProject = {
    kind: 'local' as const,
    localProjectId: 'proj-local-shared' as never,
    name: 'Shared Local Dir',
    useWorktree: false,
  };
  const localHarness = createForkHarness(undefined, {
    sourceMeta: {
      project: localProject,
      repoFullName: undefined,
      isWorktree: false,
    },
  });
  const localResult = await localHarness.service.fork({
    ...forkSpec,
    targetContext: { kind: 'new-session' },
  });
  expect(localResult).toMatchObject({ success: true, disposition: 'completed' });
  const localMeta = (await localHarness.repo.getDocMeta(getSessionRoomId(targetSessionId))) as
    | Record<string, unknown>
    | undefined;
  expect(localMeta).toMatchObject({
    id: targetSessionId,
    project: localProject,
  });
  expect(localMeta?.parentSessionId).toBeUndefined();
  expect(localMeta?.isWorktree).toBeUndefined();
  expect(localMeta?.childSessionPlacement).toBeUndefined();
});

it('rejects a standalone new-session fork when the source or its root parent is worktree-backed', async () => {
  const worktreeHarness = createForkHarness(undefined, {
    sourceMeta: {
      project: { kind: 'github', repoFullName: 'acme/demo', branch: 'main' },
      repoFullName: 'acme/demo',
      isWorktree: true,
    },
  });
  expect(
    await worktreeHarness.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-session' },
    })
  ).toMatchObject({
    success: false,
    error: { code: 'FORK_UNAVAILABLE' },
  });

  const rootId = 'root-worktree' as SessionId;
  const childOfWorktree = createForkHarness(undefined, {
    sourceMeta: {
      parentSessionId: rootId,
      project: {
        kind: 'local',
        localProjectId: 'proj-1' as never,
        name: 'Demo',
        useWorktree: false,
      },
      repoFullName: undefined,
      isWorktree: false,
    },
  });
  await childOfWorktree.repo.upsertDocMeta(getSessionRoomId(rootId), {
    meta: {
      id: rootId,
      machineId: 'machine-1',
      isWorktree: true,
      project: { kind: 'local', localProjectId: 'proj-1', name: 'Demo', useWorktree: true },
    },
  } as never);
  expect(
    await childOfWorktree.service.fork({
      ...forkSpec,
      targetContext: { kind: 'new-session' },
    })
  ).toMatchObject({
    success: false,
    error: { code: 'FORK_UNAVAILABLE' },
  });
});
