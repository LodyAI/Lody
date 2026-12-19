import { updateTestHistory } from './history-port-fixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoroRepo } from 'loro-repo';

import type {
  ACPSessionId,
  AcpSessionNotification,
  SessionHistoryInput,
  SessionId,
  WorkspaceId,
} from '@lody/shared';

import { MessageHandler } from '../src/lib/message-handler';
import type { SessionTransientStore } from '../src/lib/session-transient-store';
import { SessionDocument } from '../src/lib/loro/doc';
import type { LoroDocumentManager } from '../src/lib/loro/doc';
import type { SessionManager } from '../src/session/session-manager';
import type {
  SessionDispatchSource,
  SessionExecutionService,
} from '../src/session/session-execution-service';
import { DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS } from '../src/session/turn-history-gate';
import type { Logger } from '../src/utils/logger';
import { loadEnv } from '../src/utils/const';
import { createTestCloudPort } from './test-cloud-port';
import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';
import type { AgentClient, AgentSessionWarning } from '../src/agent/agent-client';
import type {
  AcpSessionConfigTarget,
  AcpSessionRunConfig,
} from '../src/session/acp-session-config-applier';

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  child: () => createSilentLogger(),
  close: async () => {},
});

const originalLodyServerUrl = process.env.LODY_SERVER_URL;

type MessageHandlerHost = {
  store: SessionTransientStore;
  executionService: SessionExecutionService;
  getNativeWork(sessionId: SessionId): string | null;
  getSessionMonitorState(sessionId: SessionId): { status: string; lastActivityAtMs: number | null };
  applyAcpModeAndModel(
    session: AcpSessionConfigTarget,
    config: AcpSessionRunConfig,
    context: { sessionDoc: SessionDocument }
  ): Promise<void>;
  recordAgentWarning(sessionId: SessionId, warning: AgentSessionWarning): Promise<void>;
  appendACPUpdatesToAssistantEntry(...args: unknown[]): Promise<void>;
  flushACPUpdatesNow(sessionId: SessionId): Promise<void>;
  handleAgentPermissionRequest(
    sessionId: SessionId,
    requestId: string,
    request: RequestPermissionRequest,
    model: undefined,
    client?: Pick<AgentClient, 'getAutomaticToolPermissionOutcome' | 'subscribeConfigOptions'>,
    signal?: AbortSignal
  ): Promise<RequestPermissionResponse>;
  beginConversationTurn(
    sessionId: SessionId,
    userTurnId?: string,
    gateContext?: { dispatchSource?: SessionDispatchSource; sessionDoc: SessionDocument }
  ): string;
  enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
  createAssistantEntryForTurn(
    sessionId: SessionId,
    sessionDoc: SessionDocument,
    turnId: string,
    modelInfo: undefined,
    userTurnId?: string
  ): Promise<void>;
};

// loro-repo resolves create()/destroy() on the real clock (native async), not the
// timers vitest fakes — run repo setup/teardown on real timers (same pattern as
// message-handler-acp-batching.test.ts).
const destroyRepoOnRealTimers = async (repo: LoroRepo) => {
  if (vi.isFakeTimers()) {
    vi.useRealTimers();
  }
  await repo.destroy();
};

const createHandlerHarness = async (sessionId: SessionId) => {
  const logger = createSilentLogger();
  const fakeTimersActive = vi.isFakeTimers();
  if (fakeTimersActive) {
    vi.useRealTimers();
  }
  const repo = await LoroRepo.create({});
  const doc = new SessionDocument(repo, sessionId);
  await doc.initOffline();
  if (fakeTimersActive) {
    vi.useFakeTimers();
  }

  const workspaceDocument = {
    isTransportConnected: vi.fn(() => true),
    markMachineFlockDocDirty: vi.fn(),
    registerMachine: vi.fn(),
    publishSessionPresence: vi.fn(),
    clearSessionPresence: vi.fn(),
    repo: {
      watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
      getDocMeta: vi.fn(async () => ({
        meta: { needToArchiveSessions: {}, needToDeleteSessions: {} },
      })),
    },
    getOrCreateSessionDoc: vi.fn(async () => doc),
  };
  const sessionManager = {
    on: vi.fn(),
    setRequestPermissionHandler: vi.fn(),
    getSession: vi.fn(() => null),
    getPendingSession: vi.fn(() => undefined),
  };

  const handler = new MessageHandler(
    sessionManager as unknown as SessionManager,
    workspaceDocument as unknown as LoroDocumentManager,
    logger,
    {
      token: 't',
      workspaceId: 'ws-1' as WorkspaceId,
      userId: 'u-1',
      machineId: 'm-1',
      machineName: 'machine',
      cliVersion: '0.0.0',
      cloudPort: createTestCloudPort(),
    }
  );

  return { repo, doc, sessionManager, handler: handler as unknown as MessageHandlerHost };
};

const userEntry = (id: string): SessionHistoryInput => ({
  id,
  role: 'user',
  timestamp: new Date().toISOString(),
  read: false,
  userId: 'u-1',
  fileDiff: [],
  items: [{ type: 'text', text: 'hi agent' }] as unknown as SessionHistoryInput['items'],
});

const agentChunk = (sessionId: SessionId, text: string): AcpSessionNotification => ({
  sessionId,
  update: {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
  },
});

describe('MessageHandler turn history gate (RPC fast path ordering)', () => {
  it('persists Stop failures on each turn without completing the running assistant', async () => {
    const sessionId = 'stop-failure-notices' as SessionId;
    const { repo, doc, handler } = await createHandlerHarness(sessionId);
    try {
      await updateTestHistory(doc, () => [userEntry('stop-user-1')]);
      const turnId = handler.beginConversationTurn(sessionId, 'stop-user-1', { sessionDoc: doc });
      await handler.createAssistantEntryForTurn(sessionId, doc, turnId, undefined, 'stop-user-1');
      const record = handler.executionService['deps'].recordSessionStopFailure;
      const failure = {
        phase: 'terminate' as const,
        message: 'Synthetic process termination failure',
      };
      await record(sessionId, turnId, { ...failure, phase: 'cancel' });
      await record(sessionId, turnId, { ...failure, phase: 'timeout' });
      await record(sessionId, turnId, failure);
      await record(sessionId, turnId, failure);
      await record(sessionId, 'assistant-stop-user-2', failure);

      const history = await doc.sessionData.history.readAll();
      const notices = history.filter((entry) => entry.role === 'system');
      expect(notices.map((entry) => entry.items[0])).toEqual([
        expect.objectContaining({
          type: 'system_notice',
          name: 'agent_warning',
          meta: { source: 'sessionCancelFailed', message: failure.message },
        }),
        expect.objectContaining({
          type: 'system_notice',
          name: 'agent_warning',
          meta: { source: 'sessionStopTimedOut', message: failure.message },
        }),
        expect.objectContaining({
          type: 'system_notice',
          name: 'agent_warning',
          meta: { source: 'sessionTerminationFailed', message: failure.message },
        }),
        expect.objectContaining({
          type: 'system_notice',
          name: 'agent_warning',
          meta: { source: 'sessionTerminationFailed', message: failure.message },
        }),
      ]);
      expect(new Set(notices.map((entry) => entry.id)).size).toBe(4);
      const assistant = history.find((entry) => entry.id === turnId);
      expect(assistant?.finished).not.toBe(true);
      expect(assistant?.endedAt).toBeUndefined();
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('fills what a Lody Agent turn leaves unset from its Provider session defaults', async () => {
    const sessionId = 'sorbet-session-defaults' as SessionId;
    const { repo, doc, handler } = await createHandlerHarness(sessionId);
    try {
      vi.spyOn(doc, 'getMetaState').mockResolvedValue({
        agentConfigId: 'sorbet-provider',
      } as Awaited<ReturnType<SessionDocument['getMetaState']>>);
      Object.assign((handler as unknown as { workspaceDocument: object }).workspaceDocument, {
        getAgentConfigById: async () => ({
          id: 'sorbet-provider',
          sessionDefaults: {
            configOptionValues: { permission_mode: 'full-access', thought_level: 'high' },
          },
        }),
      });
      const running: Record<string, string> = { permission_mode: 'ask', thought_level: 'low' };
      const option = (id: string, values: string[]) => ({
        id,
        name: id,
        type: 'select',
        currentValue: running[id],
        options: values.map((value) => ({ value, name: value })),
      });
      const options = () => [
        option('permission_mode', ['ask', 'auto', 'full-access']),
        { ...option('thought_level', ['low', 'medium', 'high']), category: 'thought_level' },
      ];

      await handler.applyAcpModeAndModel(
        {
          sessionId,
          acpSessionId: 'acp-sorbet' as ACPSessionId,
          agentClient: {
            isCreated: () => true,
            getAvailableCommands: () => [],
            getAvailableCommandsForSession: () => [],
            getConfigOptions: options,
            setSessionConfigOption: async (_id: string, configId: string, value: string) => {
              running[configId] = value;
              return options();
            },
          } as unknown as AgentClient,
        },
        {
          cliType: 'builtin',
          agentType: 'sorbet',
          configOptionValues: { thought_level: 'medium' },
        },
        { sessionDoc: doc }
      );

      expect(running).toEqual({ permission_mode: 'full-access', thought_level: 'medium' });
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it.each(['codex', 'claude'])(
    'persists a rejected %s model as a GUI notice after the driving user turn',
    async (agentType) => {
      const sessionId = `model-rejection-${agentType}` as SessionId;
      const { repo, doc, handler } = await createHandlerHarness(sessionId);
      try {
        await updateTestHistory(doc, () => [userEntry('user-model-selection')]);
        handler.beginConversationTurn(sessionId, 'user-model-selection', { sessionDoc: doc });
        const recordWarning = handler.recordAgentWarning.bind(handler);
        let noticeWrite: Promise<void> | undefined;
        vi.spyOn(handler, 'recordAgentWarning').mockImplementation((...args) => {
          noticeWrite = recordWarning(...args);
          return noticeWrite;
        });

        await handler.applyAcpModeAndModel(
          {
            sessionId,
            acpSessionId: 'acp-model-rejection' as ACPSessionId,
            agentClient: {
              isCreated: () => true,
              getAvailableCommands: () => [],
              getAvailableCommandsForSession: () => [],
              getConfigOptions: () => [
                { id: 'model', category: 'model', type: 'select', currentValue: 'active-model' },
              ],
              unstable_setSessionModel: async () => {
                throw new Error('Requested model is unavailable');
              },
            } as unknown as AgentClient,
          },
          { agentType, modelId: 'requested-model' },
          { sessionDoc: doc }
        );
        expect(noticeWrite).toBeDefined();
        await noticeWrite;

        const history = await doc.sessionData.history.readAll();
        expect(history[0]?.id).toBe('user-model-selection');
        const notice = history.find((entry) => entry.role === 'system');
        expect(notice?.items).toEqual([
          expect.objectContaining({
            type: 'system_notice',
            name: 'agent_warning',
            meta: {
              source: 'configWarning',
              message: expect.stringContaining('model="requested-model"'),
            },
          }),
        ]);
      } finally {
        await destroyRepoOnRealTimers(repo);
      }
    }
  );

  it.each([false, true, 'write-failure', 'new-turn'] as const)(
    'drains text before a permission tool (buffered tool: %s)',
    async (includeTool) => {
      // This path exercises real LoroRepo writes. Native async completion does
      // not use Vitest's fake clock and can be starved on a loaded CI runner.
      vi.useRealTimers();
      const sessionId = 'permission-order' as SessionId;
      const { repo, doc, handler } = await createHandlerHarness(sessionId);
      try {
        await updateTestHistory(doc, () => [userEntry('user-permission')]);
        const turnId = handler.beginConversationTurn(sessionId, 'user-permission');
        await handler.createAssistantEntryForTurn(
          sessionId,
          doc,
          turnId,
          undefined,
          'user-permission'
        );
        handler.enqueueACPUpdate(sessionId, agentChunk(sessionId, 'The first '));
        await handler.flushACPUpdatesNow(sessionId);
        handler.enqueueACPUpdate(sessionId, agentChunk(sessionId, 'sentence.'));
        const failedWrite =
          includeTool === 'write-failure'
            ? vi
                .spyOn(handler, 'appendACPUpdatesToAssistantEntry')
                .mockRejectedValue(new Error('storage unavailable'))
            : undefined;
        const toolCall = {
          toolCallId: 'read-1',
          title: 'Read',
          kind: 'read' as const,
          status: 'pending' as const,
        };
        if (includeTool && includeTool !== 'new-turn')
          handler.enqueueACPUpdate(sessionId, {
            sessionId,
            update: { sessionUpdate: 'tool_call', ...toolCall },
          });
        if (includeTool === 'new-turn') {
          const drain = handler.flushACPUpdatesNow.bind(handler);
          vi.spyOn(handler, 'flushACPUpdatesNow').mockImplementationOnce(async (id) => {
            await drain(id);
            await updateTestHistory(doc, (history) => [...history, userEntry('next-user')]);
            const next = handler.beginConversationTurn(sessionId, 'next-user');
            await handler.createAssistantEntryForTurn(sessionId, doc, next, undefined, 'next-user');
          });
        }
        const outcome = { outcome: 'selected' as const, optionId: 'allow' };
        const result = await handler.handleAgentPermissionRequest(
          sessionId,
          'permission-1',
          {
            sessionId,
            toolCall,
            options: [{ kind: 'allow_once', optionId: 'allow', name: 'Allow' }],
          },
          undefined,
          {
            getAutomaticToolPermissionOutcome: () => outcome,
            subscribeConfigOptions: () => () => {},
          }
        );
        if (includeTool === 'new-turn') {
          expect(result).toEqual({ outcome: { outcome: 'cancelled' } });
          const history = await doc.sessionData.history.readAll();
          expect(history.at(-1)?.items).toEqual([]);
          expect(history[1]?.items).toEqual([{ type: 'text', text: 'The first sentence.' }]);
          return;
        }
        if (failedWrite) {
          expect(result).toEqual({ outcome: { outcome: 'cancelled' } });
          const beforeRetry = await doc.sessionData.history.readAll();
          expect(beforeRetry[1]?.items).toEqual([{ type: 'text', text: 'The first ' }]);
          failedWrite.mockRestore();
          await handler.flushACPUpdatesNow(sessionId);
          const afterRetry = await doc.sessionData.history.readAll();
          expect(afterRetry[1]?.items).toMatchObject([
            { type: 'text', text: 'The first sentence.' },
            { type: 'tool_call', toolCallId: 'read-1' },
          ]);
          return;
        }
        expect(result).toEqual({ outcome });
        handler.enqueueACPUpdate(sessionId, agentChunk(sessionId, 'A separate answer.'));
        await handler.flushACPUpdatesNow(sessionId);
        const history = await doc.sessionData.history.readAll();
        expect(history[1]?.items).toMatchObject([
          { type: 'text', text: 'The first sentence.' },
          {
            type: 'tool_call',
            toolCallId: 'read-1',
            permissionRequest: { requestId: 'permission-1', outcome },
          },
          { type: 'text', text: 'A separate answer.' },
        ]);
      } finally {
        await destroyRepoOnRealTimers(repo);
      }
    }
  );

  beforeEach(() => {
    vi.useFakeTimers();
    process.env.LODY_SERVER_URL = 'https://server.example.test';
    loadEnv();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    if (originalLodyServerUrl === undefined) {
      delete process.env.LODY_SERVER_URL;
    } else {
      process.env.LODY_SERVER_URL = originalLodyServerUrl;
    }
    loadEnv();
  });

  it('holds RPC-turn output until the user entry syncs, then orders it after the user entry', async () => {
    const sessionId = 's-gate-1' as SessionId;
    const userTurnId = 'user-turn-1';
    const { repo, doc, handler } = await createHandlerHarness(sessionId);

    try {
      const turnId = handler.beginConversationTurn(sessionId, userTurnId, {
        dispatchSource: 'rpc',
        sessionDoc: doc,
      });
      expect(turnId).toBe(`assistant:${userTurnId}`);

      // The eager assistant-entry creation (execution service does this before
      // the prompt) must defer while the user entry is missing locally.
      await handler.createAssistantEntryForTurn(sessionId, doc, turnId, undefined, userTurnId);
      expect(await doc.sessionData.history.readAll()).toHaveLength(0);

      // Streamed output arrives and the batch window elapses — still nothing
      // may be persisted ahead of the user entry.
      handler.enqueueACPUpdate(sessionId, agentChunk(sessionId, 'hello'));
      handler.enqueueACPUpdate(sessionId, agentChunk(sessionId, ' world'));
      await vi.advanceTimersByTimeAsync(200);
      expect(await doc.sessionData.history.readAll()).toHaveLength(0);

      // The user entry syncs in (as the web client's CRDT write would land).
      await updateTestHistory(doc, (history) => [...history, userEntry(userTurnId)]);
      await vi.advanceTimersByTimeAsync(200);

      const history = await doc.sessionData.history.readAll();
      expect(history.map((entry) => [entry.role, entry.id])).toEqual([
        ['user', userTurnId],
        ['assistant', turnId],
      ]);
      const items = history[1]?.items as unknown as Array<{ type: string; text: string }>;
      expect(items).toEqual([{ type: 'text', text: 'hello world' }]);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('releases output after the gate timeout when the user entry never syncs', async () => {
    const sessionId = 's-gate-2' as SessionId;
    const userTurnId = 'user-turn-2';
    const { repo, doc, handler } = await createHandlerHarness(sessionId);

    try {
      const turnId = handler.beginConversationTurn(sessionId, userTurnId, {
        dispatchSource: 'rpc',
        sessionDoc: doc,
      });
      handler.enqueueACPUpdate(sessionId, agentChunk(sessionId, 'stalled sync'));
      await vi.advanceTimersByTimeAsync(200);
      expect(await doc.sessionData.history.readAll()).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS);

      const history = await doc.sessionData.history.readAll();
      expect(history.map((entry) => [entry.role, entry.id])).toEqual([['assistant', turnId]]);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('does not gate turns dispatched from local history (crdt source)', async () => {
    const sessionId = 's-gate-3' as SessionId;
    const userTurnId = 'user-turn-3';
    const { repo, doc, handler } = await createHandlerHarness(sessionId);

    try {
      await updateTestHistory(doc, (history) => [...history, userEntry(userTurnId)]);
      const turnId = handler.beginConversationTurn(sessionId, userTurnId, {
        dispatchSource: 'crdt',
        sessionDoc: doc,
      });
      await handler.createAssistantEntryForTurn(sessionId, doc, turnId, undefined, userTurnId);
      handler.enqueueACPUpdate(sessionId, agentChunk(sessionId, 'immediate'));
      await vi.advanceTimersByTimeAsync(20);

      const history = await doc.sessionData.history.readAll();
      expect(history.map((entry) => [entry.role, entry.id])).toEqual([
        ['user', userTurnId],
        ['assistant', turnId],
      ]);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('attaches out-of-turn background permission requests to lateACPUpdateTarget, holds native work past lateActivity TTL, and cleans up on abort', async () => {
    const sessionId = 's-bg-perm' as SessionId;
    const { repo, doc, sessionManager, handler } = await createHandlerHarness(sessionId);
    sessionManager.getSession.mockReturnValue({
      hasLiveAgentProcess: () => true,
      agentClient: { reportsSessionActivity: () => false },
    } as never);

    try {
      await updateTestHistory(doc, () => [userEntry('u-1')]);
      const turnId = handler.beginConversationTurn(sessionId, 'u-1', {
        dispatchSource: 'crdt',
        sessionDoc: doc,
      });
      await handler.createAssistantEntryForTurn(sessionId, doc, turnId, undefined, 'u-1');
      await doc.sessionData.commands.applyHistoryAction({
        kind: 'finish-assistant',
        turnId,
        endedAt: 100,
      });
      handler.store.rememberFinalizedTurnForLateACPUpdates(sessionId, {
        kind: 'assistant_entry',
        assistantEntryId: turnId,
        turnId,
        turnEpoch: 1,
        source: 'finalized_turn',
        userTurnId: 'u-1',
      });
      handler.store.clearTurnState(sessionId);

      // Background continuation tool_call + permission request arrive after turn 1 finalized.
      handler.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'bg-ask-1',
          title: 'Ask user',
          kind: 'other',
          status: 'pending',
        },
      });
      const abortController = new AbortController();
      const pending = handler.handleAgentPermissionRequest(
        sessionId,
        'req-bg-1',
        {
          sessionId,
          toolCall: { toolCallId: 'bg-ask-1', title: 'Ask user', kind: 'other' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
        undefined,
        undefined,
        abortController.signal
      );

      await vi.waitFor(async () => {
        expect((await doc.getStatus())?.type).toBe('requestPermission');
      });
      // Advance past the 30s lateActivity TTL while awaiting user response:
      // both presence and native work must stay live so GC cannot evict the session.
      await vi.advanceTimersByTimeAsync(31_000);
      expect(handler.getSessionMonitorState(sessionId).status).toBe('waiting_permission');
      expect(handler.getNativeWork(sessionId)).toBe('running');

      abortController.abort();
      await expect(pending).resolves.toEqual({ outcome: { outcome: 'cancelled' } });

      expect((await doc.getStatus())?.type).toBe('idle');
      expect(handler.getSessionMonitorState(sessionId).status).toBe('idle');
      expect(handler.getNativeWork(sessionId)).toBeNull();
      const history = await doc.sessionData.history.readAll();
      expect(history[1]?.items).toContainEqual(
        expect.objectContaining({
          type: 'tool_call',
          toolCallId: 'bg-ask-1',
          permissionRequest: expect.objectContaining({
            requestId: 'req-bg-1',
            outcome: { outcome: 'cancelled' },
          }),
        })
      );
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('routes permission to lateACPUpdateTarget while a successor turn defers ACP ownership and cancels if aborted after persist', async () => {
    const sessionId = 's-bg-defer' as SessionId;
    const { repo, doc, handler } = await createHandlerHarness(sessionId);

    try {
      await updateTestHistory(doc, () => [userEntry('u-1')]);
      const turn1 = handler.beginConversationTurn(sessionId, 'u-1', {
        dispatchSource: 'crdt',
        sessionDoc: doc,
      });
      await handler.createAssistantEntryForTurn(sessionId, doc, turn1, undefined, 'u-1');
      await doc.sessionData.commands.applyHistoryAction({
        kind: 'finish-assistant',
        turnId: turn1,
        endedAt: 100,
      });
      handler.store.rememberFinalizedTurnForLateACPUpdates(sessionId, {
        kind: 'assistant_entry',
        assistantEntryId: turn1,
        turnId: turn1,
        turnEpoch: 1,
        source: 'finalized_turn',
        userTurnId: 'u-1',
      });
      handler.store.clearTurnState(sessionId);

      // Successor turn starts with deferred ACP ownership (`ownsACPUpdates: false`).
      handler.store.beginTurn(sessionId, {
        turnId: 'assistant:u-2',
        userTurnId: 'u-2',
        ownsACPUpdates: false,
      });

      // Abort right after history persistence (during setLastMessageAt) to ensure no orphaned card remains.
      const abortController = new AbortController();
      const origSetLastMessageAt = doc.setLastMessageAt.bind(doc);
      vi.spyOn(doc, 'setLastMessageAt').mockImplementation(async () => {
        abortController.abort();
        await origSetLastMessageAt();
      });

      await expect(
        handler.handleAgentPermissionRequest(
          sessionId,
          'req-defer-abort',
          {
            sessionId,
            toolCall: { toolCallId: 'bg-defer-call', title: 'Ask user', kind: 'other' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          },
          undefined,
          undefined,
          abortController.signal
        )
      ).resolves.toEqual({ outcome: { outcome: 'cancelled' } });

      const history = await doc.sessionData.history.readAll();
      expect(history[1]?.items).toContainEqual(
        expect.objectContaining({
          type: 'tool_call',
          toolCallId: 'bg-defer-call',
          permissionRequest: expect.objectContaining({
            requestId: 'req-defer-abort',
            outcome: { outcome: 'cancelled' },
          }),
        })
      );
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });
});
