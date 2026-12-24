import { mkdtemp, writeFile, rm, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { withHistoryPort } from '../../tests/history-port-fixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoroDoc, LoroMap } from 'loro-crdt';
import { SessionDocument } from '../lib/loro/doc';
import { composeTestSessionDoc } from '../../tests/session-doc-fixture';
import {
  SessionStatusFactory,
  type AgentConfigId,
  type MachineId,
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
  type SessionTurnInputConfig,
} from '@lody/shared';
import type { ReplaceEditableTailInput } from '@lody/shared/session-data';
import { turnExecutionDigest } from '@lody/shared/e2ee-execution-intent';
import { SessionEditAndResendService } from './session-edit-and-resend-service';
import { SessionExecutionService } from './session-execution-service';
import { createSessionBackend } from './session-backend';

const sessionId = 'session-1' as SessionId;
const machineId = 'machine-1' as MachineId;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const historyFixture = (): SessionHistoryInput[] => [
  {
    id: 'user-1',
    timestamp: '2026-08-03T00:00:00.000Z',
    role: 'user',
    items: [{ type: 'text', text: 'first' }],
    fileDiff: [],
    finished: true,
    status: 'handled',
  },
  {
    id: 'assistant-1',
    timestamp: '2026-08-03T00:00:01.000Z',
    role: 'assistant',
    items: [{ type: 'text', text: 'answer' }],
    fileDiff: [],
    finished: true,
    acpTurnId: 'provider-turn-1',
  },
  {
    id: 'user-2',
    userId: 'original-author',
    timestamp: '2026-08-03T00:00:02.000Z',
    role: 'user',
    items: [
      { type: 'image_group', images: [{ key: 'image-1', mimeType: 'image/png' }] },
      { type: 'text', text: 'old prompt' },
    ],
    fileDiff: [],
    finished: true,
    status: 'processing',
    inputConfig: {
      prompt: 'old prompt',
      cliType: 'builtin',
      agentType: 'codex',
      modelId: 'model-1',
      configOptionValues: {
        collaboration_mode: 'plan',
      },
    },
  },
  {
    id: 'assistant-2',
    timestamp: '2026-08-03T00:00:03.000Z',
    role: 'assistant',
    items: [{ type: 'text', text: 'streaming' }],
    fileDiff: [{ filePath: 'src/a.ts', add: 1, del: 0 }],
    finished: false,
  },
];

function createHarness(
  options: {
    active?: boolean;
    resident?: boolean;
    acpSessionId?: string | null;
    pendingCreate?: Promise<unknown> | null;
    prepareError?: Error;
    persistError?: Error;
    beforeCommitFailure?: (doc: LoroDoc) => void;
    /** Lands a concurrent history edit between the eligibility check and the commit. */
    beforeReplace?: (doc: SessionDocument) => Promise<void> | void;
    /** Delays the asynchronous compensation; use a deferred to hold the gate open. */
    beforeRollback?: () => Promise<void>;
    /** A compensation whose follow-up step rejects after restoring the range. */
    rollbackError?: Error;
    meta?: Partial<SessionMeta>;
    history?: SessionHistoryInput[];
    /** Encrypted workspace: the machine's own input signer. */
    signMachineInput?: (input: {
      sessionId: string;
      targetMachineId: string;
      userTurnId: string;
      inputConfig: unknown;
    }) => Promise<string | undefined>;
  } = {}
) {
  const events: string[] = [];
  let history = options.history ?? historyFixture();
  let storedMeta: SessionMeta | undefined;
  const repo = {
    getDocMeta: vi.fn(async () => (storedMeta ? { meta: storedMeta } : undefined)),
    upsertDocMeta: vi.fn(async (_roomId: string, patch: Partial<SessionMeta>) => {
      events.push('meta');
      storedMeta = { ...storedMeta, ...patch } as SessionMeta;
    }),
  };
  const loro = new LoroDoc();
  for (const entry of history) {
    const map = loro
      .getList('history')
      .insertContainer(loro.getList('history').length, new LoroMap());
    for (const [key, value] of Object.entries(entry)) if (value !== undefined) map.set(key, value);
  }
  loro.commit();
  const realDoc = new SessionDocument(repo as never, sessionId, async () => {}, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as never);
  // The production storage entry (control-plane Mirror + one shared writer +
  // session-data seam, with the auto-read policy attached) over the fixture doc.
  composeTestSessionDoc(realDoc, { doc: loro });
  cleanups.push(() => realDoc.mirror?.dispose());
  const meta = {
    id: sessionId,
    machineId,
    createdAt: '2026-08-03T00:00:00.000Z',
    userId: 'user-1',
    status: SessionStatusFactory.idle(),
    isArchived: false,
    cliType: 'builtin',
    agentType: 'codex',
    agentConfigId: 'agent-config-1' as AgentConfigId,
    ...(options.acpSessionId === null ? {} : { acpSessionId: options.acpSessionId ?? 'acp-old' }),
    ...options.meta,
  } as SessionMeta;
  storedMeta = meta;
  const sessionDoc = withHistoryPort({
    getMetaState: vi.fn(async () => storedMeta),
    getHistory: vi.fn(realDoc.sessionData.history.readAll.bind(realDoc.sessionData.history)),
    sessionData: {
      ...realDoc.sessionData,
      commands: {
        ...realDoc.sessionData.commands,
        replaceEditableTail: vi.fn(async (input: ReplaceEditableTailInput) => {
          events.push('history');
          await options.beforeReplace?.(realDoc);
          const result = await realDoc.sessionData.commands.replaceEditableTail(input);
          if (result.status !== 'accepted') return result;
          history = await realDoc.sessionData.history.readAll();
          return {
            ...result,
            rollback: async () => {
              await options.beforeRollback?.();
              await result.rollback();
              history = loro.getList('history').toJSON() as SessionHistoryInput[];
              if (options.rollbackError) throw options.rollbackError;
            },
          };
        }),
      },
    },
  });
  const agentClient = {
    prepareReplacementSession: vi.fn(async () => {
      events.push('prepare');
      if (options.prepareError) throw options.prepareError;
      return { sessionId: 'acp-new' };
    }),
    adoptPreparedSession: vi.fn(() => events.push('adopt')),
    closeDetachedSession: vi.fn(async () => true),
  };
  const runtime = {
    acpSessionId: 'acp-old',
    agentClient,
    terminate: vi.fn(async () => {
      events.push('terminate');
    }),
  };
  let residentRuntime: typeof runtime | undefined =
    options.resident === false ? undefined : runtime;
  const createdRuntime = {
    acpSessionId: 'acp-fresh',
    agentClient,
    terminate: vi.fn(async () => {
      events.push('terminate-created');
    }),
  };
  const createSession = vi.fn(
    async (_config: unknown, agentStart?: { resumeSessionId?: string }) => {
      events.push(agentStart?.resumeSessionId ? 'create-resume' : 'create-fresh');
      const created = agentStart?.resumeSessionId ? runtime : createdRuntime;
      residentRuntime = created;
      return created;
    }
  );
  const detachSession = vi.fn((session: unknown) => {
    events.push('detach');
    if (residentRuntime === session) residentRuntime = undefined;
  });
  let barrierHeld = false;
  const executionService = {
    acceptInboxHumanInput: vi.fn(
      async (_args: {
        sessionId: SessionId;
        inputId: string;
        userId: string;
        config: SessionTurnInputConfig;
      }) => {}
    ),
    getExecutionSnapshot: vi.fn(() => ({
      hasActiveTurn: options.active === true,
      activeTurnId: options.active ? 'assistant-2' : undefined,
      hasBlockingPendingCreate: false,
      hasReusableSession: Boolean(residentRuntime),
      hasRewriteBarrier: barrierHeld,
    })),
    tryAcquireSessionRewriteBarrier: vi.fn(() => {
      barrierHeld = true;
      events.push('barrier-acquire');
      return () => {
        barrierHeld = false;
        events.push('barrier-release');
      };
    }),
    getActiveUserTurnId: vi.fn(() => (options.active ? 'user-2' : undefined)),
    cancelSession: vi.fn(async () => {
      events.push('cancel');
      return { success: true };
    }),
    waitForTurnRelease: vi.fn(async () => {
      events.push('wait-release');
    }),
  };
  const logger = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const service = new SessionEditAndResendService({
    workspaceDocument: {
      pluginResultRepository: path.join(tmpdir(), `resend-artifacts-${randomUUID()}`),
      repo,
      getOrCreateSessionDoc: vi.fn(async () => sessionDoc),
      getAgentConfigById: vi.fn(async () => ({
        id: 'agent-config-1',
        cliType: 'builtin',
        agentType: 'codex',
      })),
      isEncryptedWorkspace: () => options.signMachineInput !== undefined,
      signMachineInput: async (
        input: Parameters<NonNullable<typeof options.signMachineInput>>[0]
      ) => await options.signMachineInput?.(input),
      persistPendingChanges: vi.fn(async (reason: string) => {
        events.push(reason.endsWith('rollback') ? 'persist-rollback' : 'persist');
        if (options.persistError && reason.endsWith('commit')) {
          options.beforeCommitFailure?.(loro);
          throw options.persistError;
        }
      }),
    } as never,
    sessionManager: {
      getSession: vi.fn(() => residentRuntime),
      getPendingSession: vi.fn(() => options.pendingCreate ?? null),
      createSession,
      detachSession,
    } as never,
    executionService: executionService as never,
    userResolver: {
      resolve: vi.fn(async () => ({ name: 'User', email: 'user@example.com' })),
    } as never,
    logger: logger as never,
    workspaceId: 'workspace-1',
    machineId,
    enqueueDispatch: () => events.push('dispatch'),
  });

  return withHistoryPort({
    agentClient,
    createSession,
    createdRuntime,
    detachSession,
    events,
    executionService,
    // Read the real doc so an async auto-read write is observable, not a snapshot
    // captured at the last explicit history write.
    getHistory: () => loro.getList('history').toJSON() as SessionHistoryInput[],
    getResidentRuntime: () => residentRuntime,
    logger,
    realDoc,
    sessionDoc,
    meta,
    readStoredMeta: () => storedMeta,
    repo,
    service,
  });
}

/** A well-formed 227-character v2 record standing in for a signature over `digest`. */
const fakeIntentRecord = (digest: string | undefined) =>
  digest ? digest.repeat(4).slice(0, 227) : undefined;

const spec = {
  sessionId,
  expectedUserTurnId: 'user-2',
  replacementUserTurnId: 'user-3',
  requestedByUserId: 'user-1',
  timestamp: '2026-08-03T00:00:04.000Z',
  inputConfig: {
    prompt: 'new prompt',
    inputBlocks: [
      { type: 'image', imageId: 'image-1', mimeType: 'image/png', sizeBytes: 1 },
      { type: 'text', text: 'new prompt' },
    ],
    cliType: 'builtin' as const,
    agentType: 'codex',
  },
};

describe('SessionEditAndResendService', () => {
  it('forks before cancelling, then atomically replaces the history tail', async () => {
    const harness = createHarness({ active: true });

    const result = await harness.service.editAndResend(spec);
    expect(result, JSON.stringify(result)).toMatchObject({ success: true });

    expect(harness.agentClient.prepareReplacementSession).toHaveBeenCalledWith('provider-turn-1');
    expect(harness.events).toEqual([
      'barrier-acquire',
      'prepare',
      'cancel',
      'wait-release',
      'history',
      'meta',
      'persist',
      'adopt',
      'barrier-release',
      'dispatch',
    ]);
    expect(harness.sessionData.history.readAll().map((entry) => entry.id)).toEqual([
      'user-1',
      'assistant-1',
      'user-3',
    ]);
    await vi.waitFor(() => {
      expect(harness.sessionData.history.readAll().at(-1)).toMatchObject({
        status: 'seen',
        read: true,
      });
    });
    expect(harness.sessionData.history.readAll().at(-1)).toMatchObject({
      userId: spec.requestedByUserId,
      author: { v: 1, kind: 'human', userId: spec.requestedByUserId },
      status: 'seen',
      read: true,
      inputConfig: {
        modelId: 'model-1',
        configOptionValues: {
          collaboration_mode: 'plan',
        },
        resume: 'acp-new',
      },
    });
    const receipt = harness.executionService.acceptInboxHumanInput.mock.calls[0]?.[0];
    expect(receipt).toMatchObject({
      sessionId: spec.sessionId,
      inputId: spec.replacementUserTurnId,
      userId: spec.requestedByUserId,
    });
    expect(receipt?.config).toEqual(harness.sessionData.history.readAll().at(-1)?.inputConfig);
    expect(harness.repo.upsertDocMeta).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        acpSessionId: 'acp-new',
        latestUserMsgId: 'user-3',
        lastHandledUserMsgId: 'user-1',
      })
    );
  });

  it('signs the encrypted replacement over exactly the input its start will run', async () => {
    const signed: unknown[] = [];
    const harness = createHarness({
      active: true,
      signMachineInput: async (input) => {
        signed.push(input);
        return fakeIntentRecord(turnExecutionDigest(input));
      },
    });

    const result = await harness.service.editAndResend(spec);
    expect(result, JSON.stringify(result)).toMatchObject({ success: true });
    const stored = harness.sessionData.history.readAll().at(-1);
    expect(signed).toEqual([
      expect.objectContaining({
        sessionId,
        targetMachineId: machineId,
        userTurnId: spec.replacementUserTurnId,
      }),
    ]);
    // The start recomputes this digest from the stored row; it must match what was signed.
    expect(stored).toMatchObject({
      id: spec.replacementUserTurnId,
      e2eeIntent: fakeIntentRecord(turnExecutionDigest({ inputConfig: stored?.inputConfig })),
    });
  });

  it('refuses an encrypted replacement it cannot sign without touching history', async () => {
    const harness = createHarness({ signMachineInput: async () => undefined });
    const before = harness.sessionData.history.readAll().map((entry) => entry.id);

    expect(await harness.service.editAndResend(spec)).toMatchObject({
      success: false,
      error: { message: 'e2ee_signature_unavailable' },
    });
    expect(harness.sessionData.history.readAll().map((entry) => entry.id)).toEqual(before);
    expect(harness.repo.upsertDocMeta).not.toHaveBeenCalled();
  });

  it('edits and resends while retaining an inert legacy auto-review pointer', async () => {
    const harness = createHarness();
    harness.meta.autoReview = { runId: 'retired-review', t: 1 };

    const result = await harness.service.editAndResend(spec);

    expect(result).toMatchObject({ success: true });
    expect(harness.sessionData.history.readAll().map((entry) => entry.id)).toEqual([
      'user-1',
      'assistant-1',
      'user-3',
    ]);
    expect(harness.readStoredMeta()).toMatchObject({
      autoReview: { runId: 'retired-review', t: 1 },
      acpSessionId: 'acp-new',
      latestUserMsgId: 'user-3',
    });
  });

  it('refuses the commit when the editable tail moved after the eligibility check', async () => {
    const harness = createHarness({
      beforeReplace: async (doc) => {
        await doc.sessionData.commands.appendTurn({
          id: 'user-concurrent',
          role: 'user',
          timestamp: '2026-08-03T00:00:05.000Z',
          items: [{ type: 'text', text: 'concurrent message' }],
          fileDiff: [],
        });
      },
    });

    const result = await harness.service.editAndResend(spec);
    expect(result).toMatchObject({ success: false, error: { code: 'STALE_USER_TURN' } });
    // The concurrent user turn survives; the replacement was refused before any write.
    expect(harness.sessionData.history.readAll().map((entry) => entry.id)).toEqual([
      'user-1',
      'assistant-1',
      'user-2',
      'assistant-2',
      'user-concurrent',
    ]);
    expect(harness.repo.upsertDocMeta).not.toHaveBeenCalled();
  });

  it('waits for the asynchronous compensation before restoring meta and persisting the rollback', async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = createHarness({
      persistError: new Error('commit failed'),
      beforeRollback: async () => {
        entered();
        await gate;
      },
    });

    const pending = harness.service.editAndResend(spec);
    await started;
    // Drain scheduled continuations without relying on elapsed time.
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      // The compensation is still gated, so neither the follow-up persist nor the
      // barrier release may have happened yet.
      expect(harness.events).not.toContain('persist-rollback');
      expect(harness.events).not.toContain('barrier-release');
    } finally {
      release();
    }

    await expect(pending).resolves.toMatchObject({
      success: false,
      error: { code: 'HISTORY_WRITE_FAILED' },
    });
    expect(harness.events).toContain('persist-rollback');
    expect(harness.events).toContain('barrier-release');
    expect(harness.sessionData.history.readAll().map((entry) => entry.id)).toEqual([
      'user-1',
      'assistant-1',
      'user-2',
      'assistant-2',
    ]);
  });

  it('catches a rejected compensation, restores meta and reports the commit failure', async () => {
    const harness = createHarness({
      persistError: new Error('commit failed'),
      // The range is restored, but the compensation's own awaitable step fails.
      rollbackError: new Error('compensation follow-up failed'),
    });

    await expect(harness.service.editAndResend(spec)).resolves.toMatchObject({
      success: false,
      error: { code: 'HISTORY_WRITE_FAILED' },
    });
    expect(harness.events).toContain('persist-rollback');
    expect(harness.events).toContain('barrier-release');
    expect(harness.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to restore history after commit failure')
    );
    expect(harness.sessionData.history.readAll().map((entry) => entry.id)).toEqual([
      'user-1',
      'assistant-1',
      'user-2',
      'assistant-2',
    ]);
  });

  it('leaves the active turn untouched when provider fork fails', async () => {
    const harness = createHarness({
      active: true,
      prepareError: new Error('[ACP_FORK_FAILED] unavailable'),
    });

    await expect(harness.service.editAndResend(spec)).resolves.toMatchObject({
      success: false,
      error: { code: 'ACP_FORK_FAILED' },
    });
    expect(harness.executionService.cancelSession).not.toHaveBeenCalled();
    expect(harness.sessionData.history.readAll().map((entry) => entry.id)).toEqual([
      'user-1',
      'assistant-1',
      'user-2',
      'assistant-2',
    ]);
  });

  it('uses session/new for the first user message', async () => {
    const firstHistory: SessionHistoryInput[] = [
      {
        id: 'user-2',
        timestamp: '2026-08-03T00:00:02.000Z',
        role: 'user',
        items: [{ type: 'text', text: 'old prompt' }],
        fileDiff: [],
        finished: true,
        status: 'handled',
      },
    ];
    const harness = createHarness({ history: firstHistory });

    await expect(harness.service.editAndResend(spec)).resolves.toMatchObject({ success: true });
    expect(harness.agentClient.prepareReplacementSession).toHaveBeenCalledWith(undefined);
  });

  it('rejects an applied steer user turn', async () => {
    const history = historyFixture();
    history[2] = {
      ...history[2]!,
      inputConfig: { ...history[2]!.inputConfig, _lodyDeliveryKind: 'steer' },
    };
    const harness = createHarness({ history });

    await expect(harness.service.editAndResend(spec)).resolves.toMatchObject({
      success: false,
      error: { code: 'USER_TURN_NOT_EDITABLE' },
    });
    expect(harness.agentClient.prepareReplacementSession).not.toHaveBeenCalled();
  });

  it('retains newly accepted steer provenance through the writer and actual reader before editing', async () => {
    const harness = createHarness();
    const execution = new SessionExecutionService({
      logger: { debug: vi.fn() },
      workspaceDocument: { repo: harness.repo },
      sessionManager: {
        getPendingSession: vi.fn(() => undefined),
        getSession: vi.fn(() => undefined),
      },
    } as never);
    const backend = await createSessionBackend(harness.realDoc, { historyBackend: 'loro' });
    await execution['transitionDispatchOwnership']({
      sessionId,
      sessionDoc: harness.realDoc,
      nextUserTurnId: 'user-2',
    });
    // Once settled, pending_apply no longer protects the steer from editing.
    await execution['setUserTurnStatus'](backend, 'user-2', 'handled');
    const stored = harness.realDoc.sessionData.writer.read('user-2');
    expect(stored?.inputConfig?._lodyDeliveryKind).toBe('steer');
    const read = await harness.realDoc.sessionData.history.readAll();
    expect(read.find((entry) => entry.id === 'user-2')?.inputConfig?._lodyDeliveryKind).toBe(
      'steer'
    );
    await expect(harness.service.editAndResend(spec)).resolves.toMatchObject({
      success: false,
      error: { code: 'USER_TURN_NOT_EDITABLE' },
    });
    expect(harness.agentClient.prepareReplacementSession).not.toHaveBeenCalled();
    expect(harness.agentClient.adoptPreparedSession).not.toHaveBeenCalled();
  });

  it('requires a new logical user turn id', async () => {
    const harness = createHarness();

    await expect(
      harness.service.editAndResend({
        ...spec,
        replacementUserTurnId: spec.expectedUserTurnId,
      })
    ).resolves.toMatchObject({
      success: false,
      error: { code: 'USER_TURN_NOT_EDITABLE' },
    });
    expect(harness.agentClient.prepareReplacementSession).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'restores the old tail on commit failure with peer prefix edit=%s',
    async (peerEdit) => {
      const history = historyFixture();
      const opaqueItems = [
        { type: 'future_item', value: 42 },
        { type: 'text', text: 42, futureField: 'keep' },
      ];
      history[3] = { ...history[3]!, items: opaqueItems } as unknown as SessionHistoryInput;
      const harness = createHarness({
        persistError: new Error('disk unavailable'),
        history,
        beforeCommitFailure: peerEdit
          ? (doc) => {
              const peer = new LoroDoc();
              peer.import(doc.export({ mode: 'snapshot' }));
              (peer.getList('history').get(0) as LoroMap).set('items', [
                { type: 'text', text: 'peer prefix edit' },
              ]);
              doc.import(peer.export({ mode: 'update', from: doc.version() }));
            }
          : undefined,
      });

      await expect(harness.service.editAndResend(spec)).resolves.toMatchObject({
        success: false,
        error: { code: 'HISTORY_WRITE_FAILED' },
      });
      expect(harness.sessionData.history.readAll().map((entry) => entry.id)).toEqual([
        'user-1',
        'assistant-1',
        'user-2',
        'assistant-2',
      ]);
      expect(harness.events).toContain('persist-rollback');
      expect(harness.sessionData.history.readAll()).toEqual(
        peerEdit
          ? [
              { ...history[0], items: [{ type: 'text', text: 'peer prefix edit' }] },
              ...history.slice(1),
            ]
          : history
      );
      expect(harness.agentClient.adoptPreparedSession).not.toHaveBeenCalled();
    }
  );
});

it('normalizes inherited input configuration before edit-and-resend', async () => {
  const history = historyFixture();
  history[2]!.inputConfig = {
    ...history[2]!.inputConfig,
    modelId: '  model-1  ',
    chainDepth: 'legacy-invalid',
  } as unknown as SessionTurnInputConfig;
  const harness = createHarness({ history });
  expect(await harness.service.editAndResend(spec)).toMatchObject({ success: true });
  expect(harness.getHistory().at(-1)?.inputConfig).toMatchObject({ modelId: 'model-1' });
  expect(harness.getHistory().at(-1)?.inputConfig?.chainDepth).toBeUndefined();
});

it.each([false, true])(
  'reports a stale user turn when the selected input changes (superseded=%s)',
  async (superseded) => {
    const harness = createHarness();
    const writer = harness.sessionDoc.sessionData.writer;
    const read = writer.readSelected.bind(writer);
    const peer: SessionHistoryInput = {
      id: 'peer-latest-user',
      role: 'user',
      userId: 'peer',
      timestamp: '2026-08-03T00:00:04.000Z',
      status: 'pending',
      read: false,
      items: [{ type: 'text', text: 'Concurrent input' }],
      fileDiff: [],
    };
    vi.spyOn(writer, 'readSelected').mockImplementationOnce((...args) => {
      harness.realDoc.sessionData.writer.append(peer);
      if (superseded)
        throw Object.assign(new Error('History selection changed'), { code: 'superseded' });
      return read(...args);
    });
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    harness.agentClient.closeDetachedSession.mockImplementationOnce(async () => {
      closing.resolve();
      await release.promise;
      return true;
    });
    const pending = harness.service.editAndResend(spec);
    try {
      await closing.promise;
      expect(harness.executionService.getExecutionSnapshot().hasRewriteBarrier).toBe(true);
      release.resolve();
      expect(await pending).toMatchObject({ success: false, error: { code: 'STALE_USER_TURN' } });
      expect(harness.executionService.getExecutionSnapshot().hasRewriteBarrier).toBe(false);
    } finally {
      release.resolve();
      await pending;
    }
    expect(harness.getHistory().map((row) => row.id)).toEqual([
      ...historyFixture().map((row) => row.id),
      peer.id,
    ]);
    expect(harness.readStoredMeta()).toEqual(harness.meta);
    expect(harness.agentClient.closeDetachedSession).toHaveBeenCalledWith('acp-new');
  }
);

it.each([false, true])(
  'preserves direct local attachments on resend even when source is missing: %s',
  async (missing) => {
    const root = await mkdtemp(path.join(tmpdir(), 'resend-local-'));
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
      const history = historyFixture();
      history[2]!.items = [attachment];
      const harness = createHarness({
        history,
      });
      if (missing) await unlink(source);
      const result = await harness.service.editAndResend({
        ...spec,
        inputConfig: { ...spec.inputConfig, inputBlocks: [attachment] },
      });
      expect(result.success).toBe(true);
      const replacement = (await harness.realDoc.sessionData.history.readAll()).find(
        (entry) => entry.id === 'user-3'
      )!;
      expect(replacement.items).toEqual([attachment]);
      expect(replacement.inputConfig?.inputBlocks).toEqual([attachment]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

describe('SessionEditAndResendService non-resident first-message recovery', () => {
  const firstUserHistory = (): SessionHistoryInput[] => [
    {
      id: 'user-2',
      userId: 'user-1',
      timestamp: '2026-08-03T00:00:02.000Z',
      role: 'user',
      items: [
        { type: 'image_group', images: [{ key: 'image-1', mimeType: 'image/png' }] },
        { type: 'text', text: 'old prompt' },
      ],
      fileDiff: [],
      finished: true,
      status: 'canceled',
      inputConfig: {
        prompt: 'old prompt',
        cliType: 'builtin',
        agentType: 'codex',
        modelId: 'model-1',
      },
    },
  ];

  it.each([
    { label: 'unresumable stale acpSessionId', acpSessionId: 'codex-unmaterialized-thread' },
    { label: 'absent acpSessionId', acpSessionId: null },
  ])(
    'starts a fresh ACP session without loadSession when editing the first user message ($label)',
    async ({ acpSessionId }) => {
      const harness = createHarness({
        resident: false,
        acpSessionId,
        history: firstUserHistory(),
      });

      const result = await harness.service.editAndResend(spec);

      expect(result, JSON.stringify(result)).toMatchObject({ success: true });
      expect(harness.createSession).toHaveBeenCalledTimes(1);
      expect(harness.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId, resume: true }),
        { deferAcpSessionIdPersistence: true }
      );
      expect(harness.agentClient.prepareReplacementSession).not.toHaveBeenCalled();
      expect(harness.agentClient.adoptPreparedSession).not.toHaveBeenCalled();
      expect(harness.agentClient.closeDetachedSession).not.toHaveBeenCalled();
      expect(harness.readStoredMeta()).toMatchObject({
        acpSessionId: 'acp-fresh',
        latestUserMsgId: 'user-3',
      });
      expect(harness.getHistory().map((row) => row.id)).toEqual(['user-3']);
      expect(harness.getHistory().at(-1)?.inputConfig).toMatchObject({
        modelId: 'model-1',
        resume: 'acp-fresh',
      });
      expect(harness.getResidentRuntime()).toBe(harness.createdRuntime);
    }
  );

  it('detaches and terminates an uncommitted fresh runtime when first-message edit commit fails', async () => {
    const harness = createHarness({
      resident: false,
      acpSessionId: 'codex-unmaterialized-thread',
      history: firstUserHistory(),
      persistError: new Error('disk unavailable'),
    });

    const result = await harness.service.editAndResend(spec);

    expect(result).toMatchObject({ success: false, error: { code: 'HISTORY_WRITE_FAILED' } });
    expect(harness.detachSession).toHaveBeenCalledWith(harness.createdRuntime);
    expect(harness.createdRuntime.terminate).toHaveBeenCalledWith(true);
    expect(harness.getResidentRuntime()).toBeUndefined();
    expect(harness.readStoredMeta()).toMatchObject({
      acpSessionId: 'codex-unmaterialized-thread',
    });
    expect(harness.getHistory().map((row) => row.id)).toEqual(['user-2']);
  });

  it('still restores meta.acpSessionId via resumeSessionId when editing a later non-resident turn', async () => {
    const harness = createHarness({
      resident: false,
      acpSessionId: 'acp-old',
      history: historyFixture(),
    });

    const result = await harness.service.editAndResend(spec);

    expect(result, JSON.stringify(result)).toMatchObject({ success: true });
    expect(harness.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId, resume: true }),
      { resumeSessionId: 'acp-old', deferAcpSessionIdPersistence: true }
    );
    expect(harness.agentClient.prepareReplacementSession).toHaveBeenCalledWith('provider-turn-1');
    expect(harness.agentClient.adoptPreparedSession).toHaveBeenCalledTimes(1);
    expect(harness.readStoredMeta()).toMatchObject({
      acpSessionId: 'acp-new',
      latestUserMsgId: 'user-3',
    });
  });

  it('recovers on retry after an in-flight pending create is aborted by Stop', async () => {
    let pendingCreate: Promise<unknown> | null = Promise.resolve();
    let createCall = 0;
    const harness = createHarness({
      resident: false,
      acpSessionId: null,
      history: firstUserHistory(),
      pendingCreate,
    });
    const sessionManager = (
      harness.service as unknown as {
        deps: {
          sessionManager: {
            getPendingSession: ReturnType<typeof vi.fn>;
            createSession: ReturnType<typeof vi.fn>;
          };
        };
      }
    ).deps.sessionManager;
    sessionManager.getPendingSession.mockImplementation(() => pendingCreate);
    sessionManager.createSession.mockImplementation(
      async (_config: unknown, agentStart?: { resumeSessionId?: string }) => {
        createCall += 1;
        if (createCall === 1) {
          pendingCreate = null;
          throw new Error('session-stop');
        }
        expect(agentStart).toEqual({ deferAcpSessionIdPersistence: true });
        return harness.createdRuntime;
      }
    );

    const aborted = await harness.service.editAndResend(spec);
    expect(aborted).toMatchObject({
      success: false,
      error: { code: 'ACP_SESSION_UNAVAILABLE', message: 'session-stop' },
    });
    expect(harness.getResidentRuntime()).toBeUndefined();
    expect(harness.getHistory().map((row) => row.id)).toEqual(['user-2']);

    const retried = await harness.service.editAndResend(spec);
    expect(retried, JSON.stringify(retried)).toMatchObject({ success: true });
    expect(harness.readStoredMeta()).toMatchObject({
      acpSessionId: 'acp-fresh',
      latestUserMsgId: 'user-3',
    });
    expect(harness.getHistory().map((row) => row.id)).toEqual(['user-3']);
  });

  it('blocks editing the first user turn immediately after an agent_switched notice', async () => {
    const postSwitchHistory: SessionHistoryInput[] = [
      historyFixture()[0]!,
      historyFixture()[1]!,
      {
        id: 'notice-switch',
        timestamp: '2026-08-03T00:00:01.500Z',
        role: 'system',
        items: [
          {
            type: 'system_notice',
            name: 'agent_switched',
            meta: { toCliType: 'builtin', toAgentType: 'claude' },
          },
        ],
        fileDiff: [],
      },
      historyFixture()[2]!,
      historyFixture()[3]!,
    ];
    const harness = createHarness({
      resident: true,
      acpSessionId: 'acp-switched',
      history: postSwitchHistory,
    });

    const result = await harness.service.editAndResend(spec);
    expect(result).toMatchObject({
      success: false,
      error: { code: 'USER_TURN_NOT_EDITABLE' },
    });
    expect(harness.agentClient.prepareReplacementSession).not.toHaveBeenCalled();
  });

  it('blocks editing the trigger turn while pendingAgentSwitchHandover precedes notice write without blocking later turns on a stale marker', async () => {
    const blockedHarness = createHarness({
      resident: true,
      acpSessionId: 'acp-switched',
      meta: {
        pendingAgentSwitchHandover: {
          triggerUserTurnId: 'user-2',
          acpSessionId: 'acp-switched',
          stage: 'committed',
        },
      },
    });
    const blockedResult = await blockedHarness.service.editAndResend(spec);
    expect(blockedResult).toMatchObject({
      success: false,
      error: { code: 'USER_TURN_NOT_EDITABLE' },
    });
    expect(blockedHarness.agentClient.prepareReplacementSession).not.toHaveBeenCalled();

    const staleHarness = createHarness({
      resident: true,
      acpSessionId: 'acp-old',
      meta: {
        pendingAgentSwitchHandover: {
          triggerUserTurnId: 'user-1',
          acpSessionId: 'acp-old',
          stage: 'committed',
        },
      },
    });
    const allowedResult = await staleHarness.service.editAndResend(spec);
    expect(allowedResult, JSON.stringify(allowedResult)).toMatchObject({ success: true });
  });

  it('rejects edit-and-resend on a resident legacy non-Sorbet Bot at entry before runtime reuse', async () => {
    const harness = createHarness({
      resident: true,
      acpSessionId: 'acp-bot-claude',
      meta: {
        cliType: 'builtin',
        agentType: 'claude',
        bot: { version: 1 },
      },
    });
    const result = await harness.service.editAndResend(spec);
    expect(result).toMatchObject({
      success: false,
      error: {
        code: 'MACHINE_ACCESS_DENIED',
        message: expect.stringContaining('[BOT_AGENT_UNSUPPORTED]'),
      },
    });
    expect(harness.agentClient.prepareReplacementSession).not.toHaveBeenCalled();
  });
});
