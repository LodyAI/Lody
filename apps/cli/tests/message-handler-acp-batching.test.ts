import { getContextWindowUsageData } from '../../../packages/components/src/lib/session-usage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { RequestError } from '@agentclientprotocol/sdk';
import * as v1 from '@agentclientprotocol/sdk/unstable';
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { LoroRepo } from 'loro-repo';
import { getSessionRoomId, type ACPSessionId, type MachineId } from '@lody/shared';

import type {
  AcpSessionNotification,
  MessageContent,
  SessionHistoryInput,
  SessionFilePayload,
  SessionId,
  SessionContextWindowUsage,
  WorkspaceId,
} from '@lody/shared';

import { ConvexHttpClient } from 'convex/browser';
import type { CloudUsagePort } from '@lody/platform';
import { LODY_EXTENSION_METHODS, type SessionUsageUpdate } from 'acp-extension-core';
import type { TurnOutcomeFact } from '@lody/shared/notifications';
import { MessageHandler } from '../src/lib/message-handler';
import { captureCli } from '../src/lib/analytics/posthog';

vi.mock('../src/lib/analytics/posthog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/analytics/posthog')>();
  return {
    ...actual,
    captureCli: vi.fn(actual.captureCli),
  };
});
import { UsageTrackingService } from '../src/lib/usage/usage-tracking-service';
import { SessionDocument } from '../src/lib/loro/doc';
import type { LoroDocumentManager } from '../src/lib/loro/doc';
import { SessionManager } from '../src/session/session-manager';
import { createSessionBackend } from '../src/session/session-backend';
import { Session } from '../src/session/session';
import { createNoopSessionSandbox } from '../src/session/session-sandbox';
import type { SessionConfig } from '../src/session/types';
import { AgentClient } from '../src/agent/agent-client';
import type {
  SessionExecutionService,
  SessionExecutionServiceDeps,
} from '../src/session/session-execution-service';
import type { SessionTransientStore } from '../src/lib/session-transient-store';
import type { SessionActivePresenceControllerLegacy } from '../src/lib/loro/session-active-presence-legacy';
import type { Logger } from '../src/utils/logger';
import { loadEnv } from '../src/utils/const';
import { createTestCloudPort } from './test-cloud-port';
import { isSessionContextCompacting } from '../../../packages/components/src/lib/session-context-compaction';
import { createConversationViewFromReader } from '../../../packages/components/src/lib/conversation-view/create-conversation-view-from-reader';
import { resolveActiveAssistantTurnIdFromIndex } from '../../../packages/components/src/lib/conversation-view/index-queries';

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

const readItems = (entry: SessionHistoryInput | undefined): MessageContent[] => {
  if (!entry || !Array.isArray(entry.items)) {
    return [];
  }
  return entry.items as unknown as MessageContent[];
};

type UploadValidatedSessionFileForTest = (args: {
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  file: {
    absolutePath: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    sha256: string;
    textPreview: boolean;
  };
}) => Promise<SessionFilePayload & { downloadUrl: string }>;

const originalLodyServerUrl = process.env.LODY_SERVER_URL;

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

// Repo setup/teardown crosses native async work, so run it on real timers.
// Restoring real timers cannot settle yields already queued on a fake clock:
// persistence awaits setTimeout(0) once a drain exceeds 5ms, so on a slow
// machine a fake clock hangs it. Tests without batch-window assertions
// should keep real timers for the whole repo lifetime.
const destroyRepoOnRealTimers = async (repo: LoroRepo) => {
  if (vi.isFakeTimers()) {
    vi.useRealTimers();
  }
  await repo.destroy();
};

const createHandlerHarness = async (
  sessionIds: SessionId[],
  createManager?: (logger: Logger, document: LoroDocumentManager) => SessionManager,
  options?: {
    workspaceId?: WorkspaceId;
    usage?: CloudUsagePort | null;
    isTransportConnected?: () => boolean;
    /** A local-only workspace: no cloud attachment uploads. */
    localOnly?: boolean;
  }
) => {
  const logger = createSilentLogger();
  const fakeTimersActive = vi.isFakeTimers();
  if (fakeTimersActive) {
    vi.useRealTimers();
  }
  const repo = await LoroRepo.create({});
  const docs = new Map<SessionId, SessionDocument>();
  for (const sessionId of sessionIds) {
    const doc = new SessionDocument(repo, sessionId);
    await doc.initOffline();
    docs.set(sessionId, doc);
  }
  if (fakeTimersActive) {
    vi.useFakeTimers();
  }

  const streamsOnlineListeners = new Set<(reason: string) => void | Promise<void>>();
  const workspaceDocument = {
    getRemoteStreamsGeneration: () => undefined,
    isTransportConnected: vi.fn(options?.isTransportConnected ?? (() => true)),
    onStreamsOnline: vi.fn((listener: (reason: string) => void | Promise<void>) => {
      streamsOnlineListeners.add(listener);
      return () => {
        streamsOnlineListeners.delete(listener);
      };
    }),
    markMachineFlockDocDirty: vi.fn(),
    registerMachine: vi.fn(),
    openIdleSessionReader: async () => undefined,
    repo: {
      watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
      getDocMeta: vi.fn(async () => ({
        meta: {
          needToArchiveSessions: {},
          needToDeleteSessions: {},
        },
      })),
    },
    getOrCreateSessionDoc: vi.fn(async (sessionId: SessionId) => {
      const doc = docs.get(sessionId);
      if (!doc) {
        throw new Error(`Missing session doc for ${sessionId}`);
      }
      return doc;
    }),
  };

  const sessionManagerMock = {
    on: vi.fn(),
    setRequestPermissionHandler: vi.fn(),
    getSession: vi.fn(() => null),
    cleanUp: vi.fn(async () => {}),
  };

  const sessionManager =
    createManager?.(logger, workspaceDocument as unknown as LoroDocumentManager) ??
    (sessionManagerMock as unknown as SessionManager);
  const handler = new MessageHandler(
    sessionManager,
    workspaceDocument as unknown as LoroDocumentManager,
    logger,
    {
      token: 't',
      workspaceId: options?.workspaceId ?? ('ws-1' as WorkspaceId),
      userId: 'u-1',
      machineId: 'm-1',
      machineName: 'machine',
      cliVersion: '0.0.0',
      cloudPort: createTestCloudPort({
        ...(options?.localOnly
          ? {}
          : { attachmentUpload: { serverBaseUrl: 'https://uploads.example.test' } }),
        ...(options?.usage !== undefined ? { usage: options.usage } : {}),
      }),
    }
  );

  return {
    repo,
    docs,
    workspaceDocument,
    streamsOnlineListeners,
    emitStreamsOnline: (reason = 'meta-room-joined') => {
      for (const listener of [...streamsOnlineListeners]) {
        void listener(reason);
      }
    },
    sessionManager,
    sessionManagerMock,
    handler,
  };
};

const createContextUsageHarness = async (sessionId = 'context-policy' as SessionId) => {
  const harness = await createHandlerHarness([sessionId]);
  const host = harness.handler as unknown as {
    store: SessionTransientStore;
    beginConversationTurn(id: SessionId): string;
    enqueueContextWindowUsageUpdate(id: SessionId, usage: SessionContextWindowUsage): void;
    flushSessionContextWindowUsage(id: SessionId): Promise<void>;
    finalizeACPState(id: SessionId, turnId: string): Promise<void>;
    enqueueACPUpdate(id: SessionId, update: AcpSessionNotification): void;
    flushACPUpdatesNow(id: SessionId): Promise<void>;
    handleAgentPermissionRequest(
      id: SessionId,
      requestId: string,
      request: import('@agentclientprotocol/sdk').RequestPermissionRequest
    ): Promise<unknown>;
  };
  const doc = harness.docs.get(sessionId);
  if (!doc) throw new Error('Missing context doc');
  const writes = vi.spyOn(harness.repo, 'upsertDocMeta');
  const client = new AgentClient({
    sessionId,
    logger: createSilentLogger(),
    terminalManager: {} as never,
    agentConfig: { cliType: 'builtin', agentType: 'antigravity' },
    onUpdateMessage: () => {},
    onContextWindowUsageUpdate: (usage) => host.enqueueContextWindowUsageUpdate(sessionId, usage),
  });
  return {
    ...harness,
    host,
    sessionId,
    doc,
    emitUsage: async (usage: SessionContextWindowUsage) => {
      await client.sessionUpdate({
        sessionId: 'native',
        update: { sessionUpdate: 'usage_update', ...usage },
      });
    },
    drain: async () => {
      await Promise.all([...host.store.get(sessionId).pendingContextWindowHandlers]);
    },
    readUsage: async () =>
      (await harness.repo.getDocMeta(getSessionRoomId(sessionId)))?.meta?.contextWindowUsage,
    contextWrites: () => writes.mock.calls.filter(([, meta]) => 'contextWindowUsage' in meta),
  };
};

// Keep lifecycle forwarding, finalization, history storage and renderer projection
// real. Only ACP preparation, the provider and Git observation are synthetic.
const createRecoveryHarness = async (
  options: {
    resume?: boolean;
    promptError?: Error;
    priorOutput?: string;
    updates?: AcpSessionNotification['update'][];
    completeNormally?: boolean;
    flushBeforeReturn?: boolean;
    onPrompt?: () => Promise<void>;
    retryError?: Error;
    cleanup?: () => Promise<void>;
    /** Commands the client holds when the run-config snapshot is written. */
    commandsAtWrite?: { name: string; description?: string }[];
  } = {}
) => {
  const fakeTimersActive = vi.isFakeTimers();
  if (fakeTimersActive) vi.useRealTimers();
  const sessionId = 'stale-recovery' as SessionId;
  const userTurnId = 'recovery-input';
  const turnId = `assistant:${userTurnId}`;
  const harness = await createHandlerHarness(
    [sessionId],
    (logger, document) =>
      new SessionManager(logger, 't', 'm-1' as MachineId, 'ws-1' as WorkspaceId, document, {
        cloudPort: createTestCloudPort(),
      })
  );
  const doc = harness.docs.get(sessionId);
  if (!doc) throw new Error('Missing recovery doc');
  const { repo, workspaceDocument, handler, sessionManager: manager } = harness;
  await repo.upsertDocMeta(getSessionRoomId(sessionId), {
    id: sessionId,
    machineId: 'm-1',
    userId: 'u-1',
    cliType: 'builtin',
    agentType: 'codex',
    ...(options.resume ? { acpSessionId: 'acp-old' } : {}),
  });
  await doc.sessionData.commands.applyHistoryAction({
    kind: 'upsert-turn',
    turn: {
      id: userTurnId,
      role: 'user',
      status: 'pending',
      read: false,
      timestamp: '2026-10-17T00:00:00.000Z',
      items: [{ type: 'text', text: 'continue the synthetic task' }],
    } as SessionHistoryInput,
  });
  Object.assign(workspaceDocument.repo, {
    getDocMeta: repo.getDocMeta.bind(repo),
    upsertDocMeta: repo.upsertDocMeta.bind(repo),
    openFlockDoc: async () => ({ flock: { scan: () => [] } }),
  });
  Object.assign(workspaceDocument, {
    publishSessionPresence: () => {},
    clearSessionPresence: () => {},
    updateAcpCapabilities: async () => {},
  });
  const logger = createSilentLogger();
  const managerHost = manager as unknown as {
    sessions: Map<SessionId, Session>;
    registerSessionEvents(session: Session): void;
  };
  const host = handler as unknown as {
    executionService: SessionExecutionService;
    store: SessionTransientStore;
    sessionActivePresence: SessionActivePresenceControllerLegacy;
    machineFlockCommandWatcher: { stop(): void };
    clearScheduledACPFlush(id: SessionId): void;
    flushACPUpdatesNow(id: SessionId): Promise<void>;
  };
  host.machineFlockCommandWatcher.stop();
  const service = host.executionService;
  const outcomes: TurnOutcomeFact[] = [];
  const deps = (service as unknown as { deps: SessionExecutionServiceDeps }).deps;
  Object.assign(deps, {
    syncSessionBranchName: async () => null,
    syncLiveActivitySummary: async () => {},
    processMessageQueue: async () => {},
    maybeGenerateAndStoreSessionTitle: async () => {},
    evictForMemoryPressure: async () => ({
      availableMemoryBytes: 4 * 1024 ** 3,
      thresholdBytes: 1024 ** 3,
      hadMemoryPressure: false,
      stillUnderPressure: false,
      evictedSessionIds: [],
      pressureReason: null,
    }),
  });
  Object.assign(deps.turnFinalization, {
    onTurnOutcome: async (fact: TurnOutcomeFact) => {
      outcomes.push(fact);
    },
    flushSessionUsage: async () => {},
    persistCodeCollabTurnDiffs: async () => false,
    detectAndAssociatePR: async () => null,
    syncWorkspaceGitState: async () => {},
    notifySessionCompleted: async () => {},
    refreshCodeCollabSharedState: async () => {},
  });
  const retryStarted = Promise.withResolvers<void>();
  const finishRetry = Promise.withResolvers<void>();
  const cleanupStarted = Promise.withResolvers<void>();
  const submissions: string[] = [];
  const makeSession = (replacement: boolean) => {
    const sandbox = createNoopSessionSandbox();
    if (!replacement && options.cleanup)
      sandbox.terminate = async () => {
        cleanupStarted.resolve();
        await options.cleanup?.();
      };
    const config: SessionConfig = {
      workspaceId: 'ws-1' as WorkspaceId,
      machineId: 'm-1' as MachineId,
      requesterUserId: 'u-1',
      userName: 'Synthetic User',
      userEmail: 'synthetic@example.test',
      sessionId,
      agentCliType: 'builtin',
      agentType: 'codex',
      mcpServerIds: [],
    };
    const session = new Session(config, logger, '/tmp', sandbox);
    session.acpSessionId = (replacement ? 'acp-replacement' : 'acp-old') as ACPSessionId;
    let promptPending = false;
    session.agentClient = {
      isCreated: () => true,
      getAvailableCommands: () => [],
      getAvailableCommandsForSession: () => options.commandsAtWrite ?? [],
      getConfigOptions: () => [],
      currentModel: undefined,
      get pendingPromptCompletion() {
        return promptPending ? finishRetry.promise : null;
      },
      cancel: vi.fn(async () => {}),
      prompt: async () => {
        submissions.push(replacement ? 'replacement' : 'old');
        if (!replacement) {
          for (const update of options.updates ?? [])
            manager.emit('onACPUpdateMessage', sessionId, { sessionId, update });
          if (options.flushBeforeReturn) await host.flushACPUpdatesNow(sessionId);
          await options.onPrompt?.();
          if (options.completeNormally) return { stopReason: 'end_turn' };
          if (options.priorOutput)
            manager.emit('onACPUpdateMessage', sessionId, {
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: options.priorOutput },
              },
            });
          throw options.promptError ?? new Error('ACP connection closed');
        }
        promptPending = true;
        retryStarted.resolve();
        if (options.retryError) {
          promptPending = false;
          throw options.retryError;
        }
        try {
          await finishRetry.promise;
        } finally {
          promptPending = false;
        }
        return { stopReason: 'end_turn' };
      },
    } as unknown as AgentClient;
    vi.spyOn(session, 'exec').mockImplementation(async (command, args) =>
      command === 'git' && args.join(' ') === 'rev-parse HEAD' ? 'abc123\n' : ''
    );
    managerHost.sessions.set(sessionId, session);
    managerHost.registerSessionEvents(session);
    return session;
  };
  const originalSession = makeSession(false);
  vi.spyOn(manager, 'createSession').mockImplementation(async () => makeSession(true));
  const message: Parameters<SessionExecutionService['continueSession']>[0] = {
    type: 'session/chat',
    sessionId,
    machineId: 'm-1',
    workspaceId: 'ws-1' as WorkspaceId,
    userTurnId,
    userId: 'u-1',
    userName: 'Synthetic User',
    userEmail: 'synthetic@example.test',
    acpSessionConfig: {
      prompt: 'continue the synthetic task',
      cliType: 'builtin',
      agentType: 'codex',
    },
  };
  const emitText = (text: string) =>
    manager.emit('onACPUpdateMessage', sessionId, {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    });
  if (fakeTimersActive) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  return {
    ...harness,
    doc,
    host,
    service,
    manager,
    originalSession,
    applyConfig: deps.applyAcpModeAndModel,
    message,
    sessionId,
    turnId,
    retryStarted,
    finishRetry,
    cleanupStarted,
    submissions,
    outcomes,
    emitText,
    close: async () => {
      service.stopCompletionPublication();
      await host.sessionActivePresence.close();
      await service.drainInboxExecutions();
      await destroyRepoOnRealTimers(repo);
    },
  };
};

const syntheticGeneratedImage = {
  imageId: 'generated-image',
  mimeType: 'image/png',
  fileName: 'result.png',
  sizeBytes: 68,
  width: 1,
  height: 1,
  downloadUrl: 'https://uploads.example.test/generated-image',
};
const syntheticImageGroup = {
  type: 'image_group' as const,
  images: [
    {
      imageId: 'generated-image',
      mimeType: 'image/png',
      fileName: 'result.png',
      sizeBytes: 68,
      width: 1,
      height: 1,
    },
  ],
};

// Exercise AgentClient's raw-tool suppression and the manager's real image callbacks.
const createImageClient = (h: Awaited<ReturnType<typeof createRecoveryHarness>>) => {
  const client = new AgentClient({
    sessionId: h.sessionId,
    logger: createSilentLogger(),
    terminalManager: {} as never,
    agentConfig: { cliType: 'builtin', agentType: 'codex' },
    onUpdateMessage: (update) => {
      h.manager.emit('onACPUpdateMessage', h.sessionId, update);
    },
    onImageGenerationBegin: (event) => {
      h.manager.emit('onImageGenerationBegin', h.sessionId, event);
    },
    onImageGenerationEnd: (event) => {
      h.manager.emit('onImageGenerationEnd', h.sessionId, event);
    },
  });
  (client as unknown as { acpSessionId: ACPSessionId }).acpSessionId = 'acp-old' as ACPSessionId;
  return {
    begin: () =>
      client.sessionUpdate({
        sessionId: 'acp-old',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'image-call',
          title: 'Image generation',
          status: 'in_progress',
          _meta: { lody: { toolName: 'ImageGeneration' } },
        },
      }),
    end: (status: 'completed' | 'failed' = 'completed') =>
      client.sessionUpdate({
        sessionId: 'acp-old',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'image-call',
          status,
          ...(status === 'completed'
            ? {
                content: [
                  {
                    type: 'content',
                    content: {
                      type: 'image',
                      mimeType: 'image/png',
                      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
                    },
                  },
                ],
              }
            : {}),
        },
      }),
  };
};

describe('MessageHandler ACP batching', () => {
  it('image-only acceptance: persisted image content succeeds without ACP reply chunks', async () => {
    const h = await createRecoveryHarness({
      completeNormally: true,
      updates: [{ sessionUpdate: 'config_option_update', configOptions: [] }],
      onPrompt: async () => {
        const imageHost = h.handler as unknown as {
          appendAssistantImageGroupToActiveTurn(args: {
            sessionDoc: SessionDocument;
            turnId: string;
            content: typeof syntheticImageGroup;
          }): Promise<boolean>;
        };
        expect(
          await imageHost.appendAssistantImageGroupToActiveTurn({
            sessionDoc: h.doc,
            turnId: h.turnId,
            content: syntheticImageGroup,
          })
        ).toBe(true);
      },
    });
    try {
      await h.service.continueSession(h.message);
      await h.service.drainInboxExecutions();
      const history = await h.doc.sessionData.history.readAll();
      expect(readItems(history.find((entry) => entry.id === h.turnId))).toEqual([
        syntheticImageGroup,
      ]);
      expect(history.find((entry) => entry.id === h.message.userTurnId)?.status).toBe('handled');
      expect(h.outcomes.map((fact) => fact.outcome)).toEqual([{ kind: 'succeeded' }]);
    } finally {
      await h.close();
    }
  });

  it.each(['success', 'upload-failed', 'write-refused', 'failed-status', 'begin-only'] as const)(
    'image lifecycle acceptance: $0 settles from persisted output after the upload tail',
    async (kind) => {
      const uploadStarted = Promise.withResolvers<void>();
      const allowUpload = Promise.withResolvers<void>();
      const observationStarted = Promise.withResolvers<void>();
      const h = await createRecoveryHarness({
        completeNormally: true,
        onPrompt: async () => {
          const images = createImageClient(h);
          await images.begin();
          if (kind !== 'begin-only')
            await images.end(kind === 'failed-status' ? 'failed' : 'completed');
        },
      });
      const imageHost = h.handler as unknown as {
        uploadSessionImageFile: () => Promise<typeof syntheticGeneratedImage>;
      };
      vi.spyOn(imageHost, 'uploadSessionImageFile').mockImplementation(async () => {
        uploadStarted.resolve();
        await allowUpload.promise;
        if (kind === 'upload-failed') throw new Error('Synthetic upload refused');
        if (kind === 'write-refused')
          await h.doc.sessionData.commands.applyHistoryAction({
            kind: 'remove-turn',
            turnId: h.turnId,
          });
        return syntheticGeneratedImage;
      });
      const observe = h.handler.observePromptContentForTurn.bind(h.handler);
      vi.spyOn(h.handler, 'observePromptContentForTurn').mockImplementation((...args) => {
        observationStarted.resolve();
        return observe(...args);
      });
      const running = h.service.continueSession(h.message);
      try {
        await Promise.race([
          observationStarted.promise,
          running.then(() => {
            throw new Error('Turn ended before content observation');
          }),
        ]);
        if (kind !== 'begin-only' && kind !== 'failed-status') {
          await uploadStarted.promise;
          expect(h.outcomes).toEqual([]);
          expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(true);
          expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(true);
        }
        allowUpload.resolve();
        await running;
        await h.service.drainInboxExecutions();
        const success = kind === 'success';
        const history = await h.doc.sessionData.history.readAll();
        expect(readItems(history.find((entry) => entry.id === h.turnId))).toEqual(
          success ? [syntheticImageGroup] : []
        );
        expect(history.find((entry) => entry.id === h.message.userTurnId)?.status).toBe(
          success ? 'handled' : 'failed'
        );
        expect(h.outcomes.map((fact) => fact.outcome)).toEqual([
          success ? { kind: 'succeeded' } : { kind: 'failed', code: 'no_agent_output' },
        ]);
        expect(h.submissions).toEqual(['old']);
        expect(h.host.store.get(h.sessionId).imageGenerationUploads.size).toBe(0);
        expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(false);
        expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(false);
      } finally {
        allowUpload.resolve();
        await running;
        await h.close();
      }
    }
  );

  it.each([
    { sameId: false, endAfterSwitch: false },
    { sameId: true, endAfterSwitch: false },
    { sameId: false, endAfterSwitch: true },
    { sameId: true, endAfterSwitch: true },
  ])(
    'image epoch acceptance: late output cannot mark a successor (sameId=$sameId, endAfterSwitch=$endAfterSwitch)',
    async ({ sameId, endAfterSwitch }) => {
      // This tests epoch ownership, not time. Persistence may yield through
      // setTimeout(0); switching clocks at teardown can discard that queued yield.
      vi.useRealTimers();
      const h = await createRecoveryHarness();
      const uploadStarted = Promise.withResolvers<void>();
      const allowUpload = Promise.withResolvers<void>();
      const imageHost = h.handler as unknown as {
        uploadSessionImageFile: () => Promise<typeof syntheticGeneratedImage>;
        flushCodexGeneratedImageUploads(id: SessionId): Promise<void>;
        hasPromptEventsForTurn(id: SessionId, turnId: string): boolean;
      };
      vi.spyOn(imageHost, 'uploadSessionImageFile').mockImplementation(async () => {
        uploadStarted.resolve();
        await allowUpload.promise;
        return syntheticGeneratedImage;
      });
      const nextId = sameId ? h.turnId : 'assistant:next';
      try {
        h.host.store.beginTurn(h.sessionId, { turnId: h.turnId });
        await h.doc.sessionData.commands.applyHistoryAction({
          kind: 'upsert-turn',
          turn: {
            id: h.turnId,
            timestamp: '2026-10-26T00:00:00.000Z',
            role: 'assistant',
            items: [],
            finished: false,
          } as SessionHistoryInput,
        });
        const images = createImageClient(h);
        await images.begin();
        if (!endAfterSwitch) {
          await images.end();
          await uploadStarted.promise;
        }
        h.host.store.clearTurnState(h.sessionId);
        h.host.store.beginTurn(h.sessionId, { turnId: nextId });
        if (!sameId)
          await h.doc.sessionData.commands.applyHistoryAction({
            kind: 'upsert-turn',
            turn: {
              id: nextId,
              timestamp: '2026-10-26T00:00:00.000Z',
              role: 'assistant',
              items: [],
              finished: false,
            } as SessionHistoryInput,
          });
        if (endAfterSwitch) {
          await images.end();
          await uploadStarted.promise;
        }
        allowUpload.resolve();
        await imageHost.flushCodexGeneratedImageUploads(h.sessionId);
        expect(await h.handler.observePromptContentForTurn(h.sessionId, nextId)).toBe(false);
        expect(imageHost.hasPromptEventsForTurn(h.sessionId, nextId)).toBe(false);
        const history = await h.doc.sessionData.history.readAll();
        expect(readItems(history.find((entry) => entry.id === nextId))).toEqual([]);
        if (!sameId)
          expect(readItems(history.find((entry) => entry.id === h.turnId))).toEqual([
            syntheticImageGroup,
          ]);
        expect(h.host.store.get(h.sessionId).imageGenerationUploads.size).toBe(0);
      } finally {
        allowUpload.resolve();
        await imageHost.flushCodexGeneratedImageUploads(h.sessionId);
        await h.close();
      }
    }
  );

  it('image epoch acceptance: generation begun without an active owner stays outside the next turn', async () => {
    const h = await createRecoveryHarness();
    const imageHost = h.handler as unknown as {
      uploadSessionImageFile: () => Promise<typeof syntheticGeneratedImage>;
      flushCodexGeneratedImageUploads(id: SessionId): Promise<void>;
    };
    vi.spyOn(imageHost, 'uploadSessionImageFile').mockResolvedValue(syntheticGeneratedImage);
    try {
      h.host.store.beginTurn(h.sessionId, { turnId: 'old-turn' });
      const old = h.host.store.getCurrentACPUpdateTarget(h.sessionId);
      if (!old) throw new Error('Missing synthetic target');
      h.host.store.rememberFinalizedTurnForLateACPUpdates(h.sessionId, old);
      h.host.store.clearTurnState(h.sessionId);
      const images = createImageClient(h);
      await images.begin();
      h.host.store.beginTurn(h.sessionId, { turnId: 'next-turn' });
      await images.end();
      await imageHost.flushCodexGeneratedImageUploads(h.sessionId);
      const history = await h.doc.sessionData.history.readAll();
      const imageEntry = history.find((entry) =>
        readItems(entry).some((item) => item.type === 'image_group')
      );
      expect(imageEntry?.id).toMatch(/^assistant-image-/);
      expect(readItems(imageEntry)).toEqual([syntheticImageGroup]);
      expect(await h.handler.observePromptContentForTurn(h.sessionId, 'next-turn')).toBe(false);
    } finally {
      await imageHost.flushCodexGeneratedImageUploads(h.sessionId);
      await h.close();
    }
  });

  it('image cancellation acceptance: Stop retains ownership until the upload drains', async () => {
    const uploadStarted = Promise.withResolvers<void>();
    const allowUpload = Promise.withResolvers<void>();
    const observationStarted = Promise.withResolvers<void>();
    const h = await createRecoveryHarness({
      completeNormally: true,
      onPrompt: async () => {
        const images = createImageClient(h);
        await images.begin();
        await images.end();
      },
    });
    const imageHost = h.handler as unknown as {
      uploadSessionImageFile: () => Promise<typeof syntheticGeneratedImage>;
    };
    vi.spyOn(imageHost, 'uploadSessionImageFile').mockImplementation(async () => {
      uploadStarted.resolve();
      await allowUpload.promise;
      return syntheticGeneratedImage;
    });
    const observe = h.handler.observePromptContentForTurn.bind(h.handler);
    vi.spyOn(h.handler, 'observePromptContentForTurn').mockImplementation((...args) => {
      observationStarted.resolve();
      return observe(...args);
    });
    const running = h.service.continueSession(h.message);
    try {
      await observationStarted.promise;
      await uploadStarted.promise;
      await h.service.cancelSession({
        type: 'session/cancel',
        sessionId: h.sessionId,
        turnId: h.turnId,
        machineId: 'm-1',
        workspaceId: 'ws-1' as WorkspaceId,
      });
      expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(true);
      expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(true);
      expect(h.outcomes).toEqual([]);
      allowUpload.resolve();
      await running;
      expect(
        (await h.doc.sessionData.history.readAll()).find(
          (entry) => entry.id === h.message.userTurnId
        )?.status
      ).toBe('canceled');
      expect(h.outcomes.map((fact) => fact.outcome.kind)).toEqual(['cancelled']);
      expect(h.host.store.get(h.sessionId).imageGenerationUploads.size).toBe(0);
      expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(false);
      expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(false);
    } finally {
      allowUpload.resolve();
      await running;
      await h.close();
    }
  });

  it('image lifecycle events prevent stale prompt replay even when no image is produced', async () => {
    const h = await createRecoveryHarness({
      onPrompt: async () => {
        const images = createImageClient(h);
        await images.begin();
        await images.end('failed');
      },
    });
    h.finishRetry.resolve();
    try {
      await h.service.continueSession(h.message);
      await h.service.drainInboxExecutions();
      expect(h.submissions).toEqual(['old']);
      expect(h.outcomes.map((fact) => fact.outcome)).toEqual([
        { kind: 'unknown', code: 'agent_disconnected' },
      ]);
    } finally {
      await h.close();
    }
  });

  it('writes the commands observed when the run-config snapshot is persisted', async () => {
    const h = await createRecoveryHarness({
      completeNormally: true,
      updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } }],
      commandsAtWrite: [{ name: 'goal', description: 'goal' }],
    });
    try {
      await h.service.continueSession(h.message);
      await h.service.drainInboxExecutions();
      await vi.waitFor(() =>
        expect(h.doc.mirror?.getState().acpRuntimeConfig).toMatchObject({
          acpSessionId: 'acp-old',
          availableCommands: [{ name: 'goal', description: 'goal' }],
        })
      );
    } finally {
      await h.close();
    }
  });

  it('stores commands a standard agent advertises before its first assistant entry', async () => {
    const h = await createRecoveryHarness();
    const advertise = (acpSessionId: string, name: string) =>
      h.manager.emit('onACPUpdateMessage', h.sessionId, {
        sessionId: acpSessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name, description: name }],
        },
      });
    try {
      await h.doc.applyAcpRuntimeConfigPatch(h.message.userTurnId, {
        acpSessionId: 'acp-old' as ACPSessionId,
        modelId: 'synthetic-model',
      });
      expect(h.host.store.getCurrentACPUpdateTarget(h.sessionId)).toBeUndefined();
      advertise('acp-detached', 'stale');
      advertise('acp-old', 'goal');

      await vi.waitFor(() =>
        expect(h.doc.mirror?.getState().acpRuntimeConfig).toMatchObject({
          acpSessionId: 'acp-old',
          modelId: 'synthetic-model',
          availableCommands: [{ name: 'goal', description: 'goal' }],
        })
      );
      expect(h.host.store.get(h.sessionId).acpUpdateBuffer).toEqual([]);
    } finally {
      await h.close();
    }
  });

  const buildConfigOptions = (mode: string, thoughtLevel: string, model = 'model-a') => [
    {
      id: 'mode',
      name: 'Mode',
      type: 'select' as const,
      category: 'mode',
      currentValue: mode,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      type: 'select' as const,
      category: 'model',
      currentValue: model,
      options: [
        { value: 'model-a', name: 'Model A' },
        { value: 'model-b', name: 'Model B' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thought level',
      type: 'select' as const,
      category: 'thought_level',
      currentValue: thoughtLevel,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra High' },
      ],
    },
  ];

  const restoredRunConfig = {
    cliType: 'builtin',
    agentType: 'antigravity',
    modeId: 'auto',
    modelId: 'model-b',
    configOptionValues: { thought_level: 'xhigh' },
  } as const;

  const confirmedRuntimeConfig = {
    acpSessionId: 'acp-old' as ACPSessionId,
    modeId: 'auto',
    modelId: 'model-b',
    configOptionValues: { mode: 'auto', model: 'model-b', thought_level: 'xhigh' },
  };

  const wireIntermediateConfigSwitch = (h: Awaited<ReturnType<typeof createRecoveryHarness>>) => {
    const observed = vi.fn(
      async (_machine: string, _agent: string, _version: string, _options: unknown) => true
    );
    Object.assign(h.workspaceDocument, {
      getAcpCapabilities: async () => ({ sourceVersion: 'v-test' }),
      recordObservedAcpModelConfigOptions: observed,
    });
    Object.assign(h.originalSession, {
      getAgentIdentity: () => ({ agentConfigId: 'agent-cfg-1' }),
    });

    let liveOptions = buildConfigOptions('default', 'high');
    const notify = () =>
      h.manager.emit('onACPUpdateMessage', h.sessionId, {
        sessionId: 'acp-old',
        update: { sessionUpdate: 'config_option_update', configOptions: liveOptions },
      });
    Object.assign(h.originalSession.agentClient as object, {
      reportsSessionActivity: () => false,
      getConfigOptions: () => liveOptions,
      setSessionMode: async (_id: string, mode: string) => {
        liveOptions = buildConfigOptions(mode, 'high');
        h.manager.emit('onACPUpdateMessage', h.sessionId, {
          sessionId: 'acp-old',
          update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
        });
        notify();
      },
      unstable_setSessionModel: async (_id: string, model: string) => {
        liveOptions = buildConfigOptions('auto', 'high', model);
        notify();
      },
      setSessionConfigOption: async (_id: string, configId: string, value: string) => {
        if (configId === 'thought_level') {
          liveOptions = buildConfigOptions('auto', value, 'model-b');
        }
        return liveOptions;
      },
    });
    return (level: string) =>
      expect(observed).toHaveBeenCalledWith(
        'm-1',
        'agent-cfg-1',
        'v-test',
        ['mode', 'model', 'thought_level'].map((id) =>
          expect.objectContaining({
            id,
            ...(id === 'thought_level' ? { currentValue: level } : {}),
          })
        )
      );
  };

  it('ignores out-of-turn config_option_update for acpRuntimeConfig while preserving passive option discovery', async () => {
    const h = await createRecoveryHarness({ resume: true });
    try {
      const expectObserved = wireIntermediateConfigSwitch(h);
      await h.doc.applyAcpRuntimeConfigPatch(h.message.userTurnId, confirmedRuntimeConfig);
      expect(h.host.store.getCurrentACPUpdateTarget(h.sessionId)).toBeUndefined();

      await h.applyConfig(h.originalSession, restoredRunConfig, { sessionDoc: h.doc });
      h.manager.emit('onACPUpdateMessage', h.sessionId, {
        sessionId: 'acp-old',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: buildConfigOptions('auto', 'low', 'model-b'),
        },
      });
      h.manager.emit('onACPUpdateMessage', h.sessionId, {
        sessionId: 'acp-old',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'goal', description: 'goal' }],
        },
      });

      await vi.waitFor(async () => {
        expectObserved('high');
        expectObserved('low');
        expect((await h.doc.getDocState())?.acpRuntimeConfig?.availableCommands).toEqual([
          { name: 'goal', description: 'goal' },
        ]);
      });
      expect((await h.doc.getDocState())?.acpRuntimeConfig).toMatchObject({
        ...confirmedRuntimeConfig,
        basedOnUserTurnId: h.message.userTurnId,
        revision: 2,
      });
      expect(h.host.store.get(h.sessionId).acpUpdateBuffer).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('still updates acpRuntimeConfig when config_option_update arrives during a driving user turn', async () => {
    const h = await createRecoveryHarness({
      completeNormally: true,
      updates: [
        {
          sessionUpdate: 'config_option_update',
          configOptions: buildConfigOptions('auto', 'medium'),
        },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
      ],
    });
    try {
      await h.service.continueSession(h.message);
      await h.service.drainInboxExecutions();

      await vi.waitFor(async () =>
        expect((await h.doc.getDocState())?.acpRuntimeConfig).toMatchObject({
          basedOnUserTurnId: h.message.userTurnId,
          modeId: 'auto',
          modelId: 'model-a',
          configOptionValues: {
            mode: 'auto',
            model: 'model-a',
            thought_level: 'medium',
          },
        })
      );
    } finally {
      await h.close();
    }
  });

  it('keeps confirmed acpRuntimeConfig across pre-apply buffered and intermediate setup updates on an active turn', async () => {
    const h = await createRecoveryHarness();
    try {
      const expectObserved = wireIntermediateConfigSwitch(h);
      h.host.store.beginTurn(h.sessionId, {
        turnId: h.turnId,
        assistantEntryId: h.turnId,
        userTurnId: h.message.userTurnId,
      });
      h.manager.emit('onACPUpdateMessage', h.sessionId, {
        sessionId: 'acp-old',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: buildConfigOptions('auto', 'low', 'model-b'),
        },
      });
      h.manager.emit('onACPUpdateMessage', h.sessionId, {
        sessionId: 'acp-old',
        update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
      });

      await h.applyConfig(h.originalSession, restoredRunConfig, {
        sessionDoc: h.doc,
        basedOnUserTurnId: h.message.userTurnId,
      });
      await h.host.flushACPUpdatesNow(h.sessionId);

      await vi.waitFor(async () => {
        expectObserved('low');
        expectObserved('high');
        expect((await h.doc.getDocState())?.acpRuntimeConfig).toMatchObject({
          ...confirmedRuntimeConfig,
          basedOnUserTurnId: h.message.userTurnId,
          revision: 1,
        });
      });
      expect(h.host.store.get(h.sessionId).acpUpdateBuffer).toEqual([]);

      h.manager.emit('onACPUpdateMessage', h.sessionId, {
        sessionId: 'acp-old',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: buildConfigOptions('auto', 'low', 'model-b'),
        },
      });
      await h.host.flushACPUpdatesNow(h.sessionId);
      expect((await h.doc.getDocState())?.acpRuntimeConfig).toMatchObject({
        configOptionValues: { mode: 'auto', model: 'model-b', thought_level: 'low' },
      });
    } finally {
      await h.close();
    }
  });

  it.each(['turn-2', undefined] as const)(
    'does not route intermediate setup updates into the previous finalized turn snapshot (basedOnUserTurnId=%s)',
    async (basedOnUserTurnId) => {
      vi.useRealTimers();
      const h = await createRecoveryHarness();
      try {
        wireIntermediateConfigSwitch(h);
        await h.doc.applyAcpRuntimeConfigPatch(h.message.userTurnId, confirmedRuntimeConfig);
        h.host.store.rememberFinalizedTurnForLateACPUpdates(h.sessionId, {
          kind: 'assistant_entry',
          assistantEntryId: h.turnId,
          turnId: h.turnId,
          turnEpoch: 1,
          source: 'finalized_turn',
          userTurnId: h.message.userTurnId,
        });
        h.host.store.beginTurn(h.sessionId, {
          turnId: 'assistant:turn-2',
          assistantEntryId: 'assistant:turn-2',
          ...(basedOnUserTurnId ? { userTurnId: basedOnUserTurnId } : {}),
          ownsACPUpdates: false,
        });

        await h.applyConfig(h.originalSession, restoredRunConfig, {
          sessionDoc: h.doc,
          ...(basedOnUserTurnId ? { basedOnUserTurnId } : {}),
        });
        await h.host.flushACPUpdatesNow(h.sessionId);

        expect((await h.doc.getDocState())?.acpRuntimeConfig).toEqual({
          ...confirmedRuntimeConfig,
          basedOnUserTurnId: h.message.userTurnId,
          revision: 1,
        });
      } finally {
        await h.close();
      }
    }
  );

  it.each([
    [1, 'intermediate'],
    [2, 'intermediate'],
    [1, 'restore'],
    [2, 'restore'],
  ] as const)(
    'fences delayed ACP v%s %s notifications end-to-end across real wire streams without blocking',
    async (version, scenario) => {
      vi.useRealTimers();
      const h = await createRecoveryHarness();
      const sessionId = 'acp-old';
      const wireOptions = (options: ReturnType<typeof buildConfigOptions>) =>
        version === 1 ? options : options.map(({ id, ...rest }) => ({ ...rest, configId: id }));
      const sendUpdate = async (
        client: v1.AgentConnection['client'] | v2.AgentConnection['client'],
        update: Record<string, unknown>
      ) => {
        if (version === 1) {
          await (client as v1.AgentConnection['client']).notify(v1.methods.client.session.update, {
            sessionId,
            update: update as v1.SessionUpdate,
          });
        } else {
          await (client as v2.AgentConnection['client']).notify(v2.methods.client.session.update, {
            sessionId,
            update: update as v2.SessionUpdate,
          });
        }
      };
      const emitQueuedStale = async (
        client: v1.AgentConnection['client'] | v2.AgentConnection['client']
      ) => {
        await sendUpdate(client, {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
        });
        await sendUpdate(client, {
          sessionUpdate: 'config_option_update',
          configOptions: wireOptions(buildConfigOptions('auto', 'high', 'model-b')),
        });
      };

      const clientToAgent = new TransformStream<v1.AnyMessage, v1.AnyMessage>();
      const agentToClient = new TransformStream<v1.AnyMessage, v1.AnyMessage>();
      const clientStream = { readable: agentToClient.readable, writable: clientToAgent.writable };
      const agentStream = { readable: clientToAgent.readable, writable: agentToClient.writable };

      let liveOptions = buildConfigOptions(
        scenario === 'restore' ? 'auto' : 'default',
        scenario === 'restore' ? 'xhigh' : 'high',
        'model-b'
      );
      const setConfigCalls: Array<{ configId: string; value: unknown }> = [];
      let sentinelSeen = Promise.withResolvers<void>();

      const handleSetConfig = async (
        params: { configId: string; value: unknown },
        client: v1.AgentConnection['client'] | v2.AgentConnection['client']
      ) => {
        setConfigCalls.push({ configId: params.configId, value: params.value });
        if (params.configId === 'mode') {
          liveOptions = buildConfigOptions(String(params.value), 'high', 'model-b');
          if (scenario === 'intermediate') await emitQueuedStale(client);
        } else if (params.configId === 'thought_level') {
          liveOptions = buildConfigOptions('auto', String(params.value), 'model-b');
        }
        return { configOptions: wireOptions(liveOptions) };
      };

      const agent =
        version === 1
          ? v1
              .agent({ name: 'test-v1' })
              .onRequest(v1.methods.agent.initialize, async () => ({
                protocolVersion: 1,
                agentCapabilities: {},
              }))
              .onRequest(v1.methods.agent.session.new, async () => ({
                sessionId,
                configOptions: liveOptions,
              }))
              .onRequest(
                v1.methods.agent.session.setConfigOption,
                async ({ params, client }) =>
                  (await handleSetConfig(params, client)) as v1.SetSessionConfigOptionResponse
              )
          : v2
              .agent({ name: 'test-v2' })
              .onRequest(v2.methods.agent.initialize, async () => ({
                protocolVersion: 2,
                info: { name: 'test-v2', version: '2' },
                capabilities: { session: {} },
              }))
              .onRequest(v2.methods.agent.session.new, async () => ({
                sessionId,
                configOptions: wireOptions(liveOptions) as v2.SessionConfigOption[],
              }))
              .onRequest(
                v2.methods.agent.session.setConfigOption,
                async ({ params, client }) =>
                  (await handleSetConfig(params, client)) as v2.SetSessionConfigOptionResponse
              );

      const agentConn = agent.connect(agentStream as never);
      const client = new AgentClient({
        sessionId: h.sessionId,
        logger: createSilentLogger(),
        terminalManager: {} as never,
        agentConfig: { cliType: 'builtin', agentType: 'antigravity' },
        onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        onUpdateMessage: (update) => {
          if (
            update.update.sessionUpdate === 'available_commands_update' &&
            update.update.availableCommands.some((cmd) => cmd.name === 'sentinel')
          ) {
            sentinelSeen.resolve();
          }
          h.manager.emit('onACPUpdateMessage', h.sessionId, update);
        },
      });

      const sendSentinel = async () => {
        sentinelSeen = Promise.withResolvers<void>();
        await sendUpdate(agentConn.client, {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            version === 1
              ? { name: 'sentinel', description: 'sentinel' }
              : { type: 'command', name: 'sentinel', description: 'sentinel' },
          ],
        });
        await sentinelSeen.promise;
      };

      try {
        await client.startSession(clientStream, '/tmp');
        expect(client.getProtocolVersion()).toBe(version);
        h.originalSession.agentClient = client;
        h.host.store.beginTurn(h.sessionId, {
          turnId: h.turnId,
          assistantEntryId: h.turnId,
          userTurnId: h.message.userTurnId,
        });

        const gate = Promise.withResolvers<void>();
        vi.spyOn(client['sessionRuntime'], 'awaitSteerBarrier').mockImplementationOnce(
          () => gate.promise
        );

        if (scenario === 'restore') {
          await emitQueuedStale(agentConn.client);
          await vi.waitFor(() => expect(client.hasPendingConfigUpdates()).toBe(true));
        }

        await h.applyConfig(
          h.originalSession,
          { modeId: 'auto', configOptionValues: { thought_level: 'xhigh' } },
          { sessionDoc: h.doc, basedOnUserTurnId: h.message.userTurnId }
        );
        expect(setConfigCalls).toContainEqual({ configId: 'thought_level', value: 'xhigh' });

        await vi.waitFor(async () =>
          expect((await h.doc.getDocState())?.acpRuntimeConfig).toMatchObject({
            configOptionValues: { mode: 'auto', model: 'model-b', thought_level: 'xhigh' },
          })
        );

        gate.resolve();
        await sendSentinel();
        await h.host.flushACPUpdatesNow(h.sessionId);

        expect((await h.doc.getDocState())?.acpRuntimeConfig).toMatchObject({
          configOptionValues: { mode: 'auto', model: 'model-b', thought_level: 'xhigh' },
        });
        expect(
          client.getConfigOptions().find((option) => option.id === 'thought_level')?.currentValue
        ).toBe('xhigh');

        await sendUpdate(agentConn.client, {
          sessionUpdate: 'config_option_update',
          configOptions: wireOptions(buildConfigOptions('auto', 'low', 'model-b')),
        });
        await sendSentinel();
        await h.host.flushACPUpdatesNow(h.sessionId);
        expect((await h.doc.getDocState())?.acpRuntimeConfig).toMatchObject({
          configOptionValues: { mode: 'auto', model: 'model-b', thought_level: 'low' },
        });
      } finally {
        await client.shutdownRuntime();
        agentConn.close?.();
        await h.close();
      }
    }
  );

  it.each([false, true])(
    'silent-turn acceptance: metadata-only completion fails (flushed=%s)',
    async (flushBeforeReturn) => {
      const h = await createRecoveryHarness({
        completeNormally: true,
        flushBeforeReturn,
        updates: [
          { sessionUpdate: 'current_mode_update', currentModeId: 'auto' },
          { sessionUpdate: 'config_option_update', configOptions: [] },
          { sessionUpdate: 'available_commands_update', availableCommands: [] },
        ],
      });
      try {
        await h.service.continueSession(h.message);
        await h.service.drainInboxExecutions();
        const history = await h.doc.sessionData.history.readAll();
        expect(history.find((entry) => entry.id === h.message.userTurnId)?.status).toBe('failed');
        expect(history.flatMap(readItems)).toContainEqual(
          expect.objectContaining({
            type: 'system_notice',
            name: 'chat_failed',
            meta: expect.objectContaining({ reason: 'agent_no_output' }),
          })
        );
        expect(h.submissions).toEqual(['old']);
        expect(h.outcomes.map((fact) => fact.outcome)).toEqual([
          { kind: 'failed', code: 'no_agent_output' },
        ]);
        expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(false);
        expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(false);
        expect(h.host.store.get(h.sessionId).acpUpdateBuffer).toEqual([]);
        expect(h.doc.mirror?.getState().acpRuntimeConfig?.availableCommands).toEqual([]);
      } finally {
        await h.close();
      }
    }
  );

  it('keeps first ACP v2 turn open across _lody/session/activity_update idle before output and attributes final reply to turn 1', async () => {
    vi.useRealTimers();
    const h = await createRecoveryHarness();
    const clientToAgent = new TransformStream<v2.AnyMessage, v2.AnyMessage>();
    const agentToClient = new TransformStream<v2.AnyMessage, v2.AnyMessage>();
    const clientStream = {
      readable: agentToClient.readable,
      writable: clientToAgent.writable,
    };
    const agentStream = {
      readable: clientToAgent.readable,
      writable: agentToClient.writable,
    };
    const promptAccepted = Promise.withResolvers<void>();
    let extActivityProcessed = Promise.withResolvers<void>();

    const fakeV2Agent = v2
      .agent({ name: 'kao-v2-fake', version: '1.0.0' })
      .onRequest(v2.methods.agent.initialize, async () => ({
        protocolVersion: 2,
        info: { name: 'kao-v2-fake', version: '1.0.0' },
        capabilities: {
          session: {},
          _meta: {
            'ai.lody/session_activity': { version: 1 },
            lody: { sessionActivity: { version: 1 } },
          },
        },
      }))
      .onRequest(v2.methods.agent.session.new, async () => ({ sessionId: 'acp-v2-1' }))
      .onRequest(v2.methods.agent.session.prompt, async () => {
        promptAccepted.resolve();
        return { messageId: 'u-v2-1' };
      })
      .onNotification(v2.methods.agent.session.cancel, async () => {});

    const agentConn = fakeV2Agent.connect(agentStream);
    const realAgentClient = new AgentClient({
      sessionId: h.sessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      agentConfig: { cliType: 'builtin', agentType: 'codex' },
      onUpdateMessage: (update) => {
        h.manager.emit('onACPUpdateMessage', h.sessionId, update);
      },
      onNativeWorkChanged: (work) => {
        h.manager.emit('onNativeWorkChanged', h.sessionId, work);
      },
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    const originalExtNotification = realAgentClient.extNotification?.bind(realAgentClient);
    realAgentClient.extNotification = async (method, params) => {
      await originalExtNotification?.(method, params);
      if (method === LODY_EXTENSION_METHODS.sessionActivityUpdate) {
        extActivityProcessed.resolve();
      }
    };

    try {
      await realAgentClient.startSession(
        clientStream as unknown as Parameters<AgentClient['startSession']>[0],
        '/tmp'
      );
      h.originalSession.agentClient = realAgentClient;
      h.originalSession.acpSessionId = 'acp-v2-1' as ACPSessionId;
      h.originalSession.hasLiveAgentProcess = () => true;

      let turn1Settled = false;
      const running = h.service.continueSession(h.message).finally(() => {
        turn1Settled = true;
      });
      await promptAccepted.promise;

      await (
        agentConn.client.notify as (
          method: string,
          params: Record<string, unknown>
        ) => Promise<void>
      )(LODY_EXTENSION_METHODS.sessionActivityUpdate, {
        version: 1,
        sessionId: 'acp-v2-1',
        state: 'idle',
        backgroundTaskCount: 0,
      });
      await extActivityProcessed.promise;
      await Promise.resolve();
      await Promise.resolve();

      expect(realAgentClient.getSessionRuntime().getActivitySnapshotSync()).toEqual({
        state: 'idle',
        background: [],
      });
      expect(h.handler.getNativeWork(h.sessionId)).toBeNull();
      expect(turn1Settled).toBe(false);
      expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(true);
      expect(h.outcomes).toEqual([]);

      extActivityProcessed = Promise.withResolvers<void>();
      await (
        agentConn.client.notify as (
          method: string,
          params: Record<string, unknown>
        ) => Promise<void>
      )(LODY_EXTENSION_METHODS.sessionActivityUpdate, {
        version: 1,
        sessionId: 'acp-v2-1',
        state: 'idle',
        backgroundTaskCount: 1,
      });
      await extActivityProcessed.promise;
      await Promise.resolve();
      await Promise.resolve();

      expect(h.handler.getNativeWork(h.sessionId)).toBe('background');
      expect(turn1Settled).toBe(false);
      expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(true);

      await agentConn.client.notify(v2.methods.client.session.update, {
        sessionId: 'acp-v2-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'a-v2-1',
          content: { type: 'text', text: 'First turn final report' },
        },
      });
      await agentConn.client.notify(v2.methods.client.session.update, {
        sessionId: 'acp-v2-1',
        update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
      });

      await running;
      await h.service.drainInboxExecutions();

      expect(h.handler.getNativeWork(h.sessionId)).toBeNull();

      const history = await h.doc.sessionData.history.readAll();
      expect(history.find((entry) => entry.id === h.message.userTurnId)?.status).toBe('handled');
      expect(readItems(history.find((entry) => entry.id === h.turnId))).toContainEqual(
        expect.objectContaining({ type: 'text', text: 'First turn final report' })
      );
      expect(
        history
          .flatMap(readItems)
          .some((item) => item.type === 'system_notice' && item.meta?.reason === 'agent_no_output')
      ).toBe(false);
      expect(h.outcomes.map((fact) => fact.outcome)).toEqual([{ kind: 'succeeded' }]);
      expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(false);
    } finally {
      await realAgentClient.shutdownRuntime();
      agentConn.close();
      await h.close();
    }
  });

  it.each<{ name: string; updates: AcpSessionNotification['update'][]; visible: boolean }>([
    { name: 'no events', updates: [], visible: false },
    {
      name: 'empty text',
      updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } }],
      visible: false,
    },
    {
      name: 'whitespace thought',
      updates: [{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ' \n' } }],
      visible: false,
    },
    {
      name: 'usage',
      updates: [{ sessionUpdate: 'usage_update', used: 10, size: 100 }],
      visible: false,
    },
    {
      name: 'title',
      updates: [{ sessionUpdate: 'session_info_update', title: 'Synthetic title' }],
      visible: false,
    },
    {
      name: 'user echo',
      updates: [{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'echo' } }],
      visible: false,
    },
    {
      name: 'checklist',
      updates: [
        {
          sessionUpdate: 'plan',
          entries: [{ content: 'Investigate', priority: 'medium', status: 'in_progress' }],
        },
      ],
      visible: false,
    },
    {
      name: 'ACP 1.3 checklist',
      updates: [
        { sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'plan', entries: [] } },
      ],
      visible: false,
    },
    {
      name: 'file plan',
      updates: [
        {
          sessionUpdate: 'plan_update',
          plan: { type: 'file', planId: 'plan', path: '/tmp/synthetic-plan.md' },
        },
      ],
      visible: false,
    },
    {
      name: 'removed plan',
      updates: [{ sessionUpdate: 'plan_removed', planId: 'plan' }],
      visible: false,
    },
    {
      name: 'empty markdown plan',
      updates: [
        { sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'plan', content: '' } },
      ],
      visible: false,
    },
    {
      name: 'answer',
      updates: [
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Synthetic answer' },
        },
      ],
      visible: true,
    },
    {
      name: 'thought',
      updates: [
        {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Synthetic reasoning' },
        },
      ],
      visible: true,
    },
    {
      name: 'markdown proposal',
      updates: [
        {
          sessionUpdate: 'plan_update',
          plan: { type: 'markdown', planId: 'plan', content: 'A readable proposal' },
        },
      ],
      visible: true,
    },
    {
      name: 'tool only',
      updates: [
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tool',
          title: 'Synthetic tool',
          status: 'completed',
        },
      ],
      visible: true,
    },
    {
      name: 'sparse failed tool',
      updates: [{ sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'failed' }],
      visible: true,
    },
  ])('silent-turn content contract: $name', async ({ updates, visible }) => {
    const h = await createRecoveryHarness({ completeNormally: true, updates });
    try {
      await h.service.continueSession(h.message);
      await h.service.drainInboxExecutions();
      const history = await h.doc.sessionData.history.readAll();
      expect(history.find((entry) => entry.id === h.message.userTurnId)?.status).toBe(
        visible ? 'handled' : 'failed'
      );
      expect(history.find((entry) => entry.id === h.turnId)?.finished).toBe(true);
      expect(h.outcomes.map((fact) => fact.outcome)).toEqual([
        visible ? { kind: 'succeeded' } : { kind: 'failed', code: 'no_agent_output' },
      ]);
      expect(h.submissions).toEqual(['old']);
      expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(false);
      expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(false);
    } finally {
      await h.close();
    }
  });

  const disconnectedPromptUpdates: AcpSessionNotification['update'][] = [
    { sessionUpdate: 'current_mode_update', currentModeId: 'auto' },
    { sessionUpdate: 'plan', entries: [] },
    { sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' },
  ];
  it.each(
    disconnectedPromptUpdates.flatMap((update) =>
      [false, true].map((flushBeforeDisconnect) => ({
        update,
        sessionUpdate: update.sessionUpdate,
        flushBeforeDisconnect,
      }))
    )
  )(
    'never replays a disconnected prompt after $sessionUpdate (flushed=$flushBeforeDisconnect)',
    async ({ update, flushBeforeDisconnect }) => {
      // This tests event ownership, not time. A repo persistence yield must
      // remain runnable through close instead of being discarded with fake timers.
      vi.useRealTimers();
      const promptStarted = Promise.withResolvers<void>();
      const disconnect = Promise.withResolvers<void>();
      const h = await createRecoveryHarness({
        updates: [update],
        onPrompt: async () => {
          // Own the flush boundary so neither branch races the batch timer.
          h.host.clearScheduledACPFlush(h.sessionId);
          promptStarted.resolve();
          await disconnect.promise;
        },
      });
      h.finishRetry.resolve();
      const running = h.service.continueSession(h.message);
      try {
        await Promise.race([
          promptStarted.promise,
          running.then(() => {
            throw new Error('Turn ended before the ACP update');
          }),
        ]);
        expect(h.host.store.get(h.sessionId).acpUpdateBuffer).toHaveLength(1);
        if (flushBeforeDisconnect) {
          await h.host.flushACPUpdatesNow(h.sessionId);
          expect(h.host.store.get(h.sessionId).acpUpdateBuffer).toEqual([]);
        }
        disconnect.resolve();
        await running;
        await h.service.drainInboxExecutions();
        expect(h.submissions).toEqual(['old']);
        expect(h.outcomes.map((fact) => fact.outcome)).toEqual([
          { kind: 'unknown', code: 'agent_disconnected' },
        ]);
        expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(false);
        expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(false);
      } finally {
        disconnect.resolve();
        await running;
        await h.close();
      }
    }
  );

  it.each(['snapshot', 'progress', 'text', 'rich', 'tool'] as const)(
    'subagent content observation distinguishes $0 from lifecycle status',
    async (kind) => {
      const sessionId = 'stale-recovery';
      const snapshot: AcpSessionNotification['update'] = {
        sessionUpdate: 'subagent_event',
        event: {
          version: 1,
          sessionId,
          runId: 'child',
          type: 'snapshot',
          snapshot: {
            state: 'running',
            support: {
              stream: ['text', 'tool'],
              progress: true,
              outputRead: 'live_tail',
              cancel: true,
            },
          },
        },
      };
      const updates: AcpSessionNotification['update'][] = [snapshot];
      if (kind === 'progress')
        updates.push({
          sessionUpdate: 'subagent_event',
          event: {
            version: 1,
            sessionId,
            runId: 'child',
            type: 'progress',
            progress: { totalTokens: 12 },
          },
        });
      if (kind === 'text' || kind === 'rich' || kind === 'tool')
        updates.push({
          sessionUpdate: 'subagent_event',
          event: {
            version: 1,
            sessionId,
            runId: 'child',
            type: 'output',
            update:
              kind === 'tool'
                ? {
                    sessionUpdate: 'tool_call_update',
                    toolCallId: 'child-tool',
                    status: 'completed',
                  }
                : {
                    sessionUpdate: 'agent_message_chunk',
                    content:
                      kind === 'text'
                        ? { type: 'text', text: 'Child answer' }
                        : { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
                  },
          },
        });
      const h = await createRecoveryHarness({ updates, completeNormally: true });
      try {
        await h.service.continueSession(h.message);
        await h.service.drainInboxExecutions();
        const visible = kind === 'text' || kind === 'tool';
        expect(h.outcomes.map((fact) => fact.outcome)).toEqual([
          visible ? { kind: 'succeeded' } : { kind: 'failed', code: 'no_agent_output' },
        ]);
        const items = (await h.doc.sessionData.history.readAll()).flatMap(readItems);
        expect(items).toContainEqual(
          expect.objectContaining({ type: 'subagent_task', taskId: 'child' })
        );
      } finally {
        await h.close();
      }
    }
  );

  it('drops restore replay but persists identical live chunks across flushes', async () => {
    const sessionId = 'restore-replay' as SessionId;
    const { repo, docs, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) throw new Error('Missing synthetic doc');
    const host = handler as unknown as {
      store: SessionTransientStore;
      beginConversationTurn(id: SessionId): string;
      enqueueACPUpdate(id: SessionId, update: AcpSessionNotification): void;
      flushACPUpdatesNow(id: SessionId): Promise<void>;
    };
    const enqueue = (text: string) =>
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      });
    try {
      host.beginConversationTurn(sessionId);
      enqueue('const rows = [\n  [1]\n');
      await host.flushACPUpdatesNow(sessionId);
      host.store.beginAcpReplaySuppression(sessionId);
      enqueue('const rows = [\n');
      enqueue('  [1]\n');
      host.store.endAcpReplaySuppression(sessionId);
      enqueue(']\n');
      await host.flushACPUpdatesNow(sessionId);
      expect((await doc.sessionData.history.readAll()).flatMap(readItems)).toEqual([
        { type: 'text', text: 'const rows = [\n  [1]\n]\n' },
      ]);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });
  it('keeps content through flush and isolates next-turn, late and suppressed events', async () => {
    const sessionId = 'observations' as SessionId;
    const { repo, handler } = await createHandlerHarness([sessionId]);
    const host = handler as unknown as {
      store: SessionTransientStore;
      enqueueACPUpdate(id: SessionId, update: AcpSessionNotification): void;
      flushACPUpdatesNow(id: SessionId): Promise<void>;
      hasPromptEventsForTurn(id: SessionId, turnId: string): boolean;
    };
    const enqueue = (text: string) =>
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      });
    try {
      expect(await handler.observePromptContentForTurn(sessionId, 'first')).toBeUndefined();
      expect(host.hasPromptEventsForTurn(sessionId, 'first')).toBe(true);
      host.store.beginTurn(sessionId, { turnId: 'first' });
      expect(await handler.observePromptContentForTurn(sessionId, 'first')).toBe(false);
      expect(host.hasPromptEventsForTurn(sessionId, 'first')).toBe(false);
      enqueue('first answer');
      expect(await handler.observePromptContentForTurn(sessionId, 'first')).toBe(true);
      await host.flushACPUpdatesNow(sessionId);
      expect(await handler.observePromptContentForTurn(sessionId, 'first')).toBe(true);
      host.store.markPromptReturned(sessionId, 'first');
      const target = host.store.getCurrentACPUpdateTarget(sessionId);
      if (!target) throw new Error('Missing synthetic target');
      host.store.rememberFinalizedTurnForLateACPUpdates(sessionId, target);
      host.store.clearTurnState(sessionId);
      host.store.beginTurn(sessionId, { turnId: 'second', ownsACPUpdates: false });
      enqueue('late first answer');
      await host.flushACPUpdatesNow(sessionId);
      expect(await handler.observePromptContentForTurn(sessionId, 'first')).toBeUndefined();
      expect(await handler.observePromptContentForTurn(sessionId, 'second')).toBe(false);
      host.store.activateTurnACPUpdateTarget(sessionId, 'second');
      host.store.beginAcpReplaySuppression(sessionId);
      enqueue('native replay');
      host.store.endAcpReplaySuppression(sessionId);
      expect(await handler.observePromptContentForTurn(sessionId, 'second')).toBe(false);
      host.store.clearTurnState(sessionId);
      expect(await handler.observePromptContentForTurn(sessionId, 'second')).toBeUndefined();
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  describe('images a tool returns', () => {
    const screenshot =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
    const toolImage = () => ({
      type: 'content' as const,
      content: { type: 'image' as const, mimeType: 'image/png', data: screenshot },
    });

    const runToolWithImages = async (
      options: { localOnly?: boolean; upload?: () => Promise<typeof syntheticGeneratedImage> } = {}
    ) => {
      const sessionId = 'tool-images' as SessionId;
      const { repo, docs, handler } = await createHandlerHarness([sessionId], undefined, {
        localOnly: options.localOnly,
      });
      const doc = docs.get(sessionId);
      if (!doc) throw new Error('Missing synthetic doc');
      const host = handler as unknown as {
        beginConversationTurn(id: SessionId): string;
        enqueueACPUpdate(id: SessionId, update: AcpSessionNotification): void;
        flushACPUpdatesNow(id: SessionId): Promise<void>;
        uploadSessionImageFile: () => Promise<typeof syntheticGeneratedImage>;
      };
      const upload = vi
        .spyOn(host, 'uploadSessionImageFile')
        .mockImplementation(options.upload ?? (async () => syntheticGeneratedImage));
      try {
        host.beginConversationTurn(sessionId);
        host.enqueueACPUpdate(sessionId, {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'browser-screenshot',
            title: 'Take screenshot',
            kind: 'other',
            status: 'in_progress',
            content: [toolImage()],
          },
        });
        // Agents resend the whole tool content on completion.
        host.enqueueACPUpdate(sessionId, {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'browser-screenshot',
            status: 'completed',
            content: [
              toolImage(),
              { type: 'content', content: { type: 'text', text: 'Captured the page' } },
              {
                type: 'content',
                content: { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zy8+' },
              },
            ],
          },
        });
        await host.flushACPUpdatesNow(sessionId);
        const items = readItems((await doc.sessionData.history.readAll())[0]);
        return {
          items,
          uploads: upload.mock.calls.length,
          json: JSON.stringify(await doc.sessionData.history.readAll()),
        };
      } finally {
        await destroyRepoOnRealTimers(repo);
      }
    };

    it('uploads a tool image once in a cloud workspace and shows it in the conversation', async () => {
      const { items, uploads, json } = await runToolWithImages();
      const { downloadUrl: _downloadUrl, ...saved } = syntheticGeneratedImage;
      expect(items).toMatchObject([
        {
          type: 'tool_call',
          toolCallId: 'browser-screenshot',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: { type: 'image', data: '', _meta: { lody: { sessionImage: saved } } },
            },
            { type: 'content', content: { type: 'text', text: 'Captured the page' } },
            // Session images do not accept SVG, so it is shown as not saved.
            {
              type: 'content',
              content: { type: 'image', data: '', _meta: { lody: { imageOmitted: true } } },
            },
          ],
        },
      ]);
      expect(uploads).toBe(1);
      expect(json).not.toContain(screenshot);
    });

    it('saves images from a subagent tool the same way', async () => {
      const sessionId = 'child-tool-images' as SessionId;
      const { repo, docs, handler } = await createHandlerHarness([sessionId]);
      const doc = docs.get(sessionId);
      if (!doc) throw new Error('Missing synthetic doc');
      const host = handler as unknown as {
        beginConversationTurn(id: SessionId): string;
        enqueueACPUpdate(id: SessionId, update: AcpSessionNotification): void;
        flushACPUpdatesNow(id: SessionId): Promise<void>;
        uploadSessionImageFile: () => Promise<typeof syntheticGeneratedImage>;
      };
      vi.spyOn(host, 'uploadSessionImageFile').mockResolvedValue(syntheticGeneratedImage);
      try {
        host.beginConversationTurn(sessionId);
        host.enqueueACPUpdate(sessionId, {
          sessionId,
          update: {
            sessionUpdate: 'subagent_event',
            event: {
              version: 1,
              sessionId,
              runId: 'child',
              type: 'snapshot',
              snapshot: {
                state: 'running',
                support: {
                  stream: ['tool'],
                  progress: false,
                  outputRead: 'live_tail',
                  cancel: false,
                },
              },
            },
          },
        } as AcpSessionNotification);
        host.enqueueACPUpdate(sessionId, {
          sessionId,
          update: {
            sessionUpdate: 'subagent_event',
            event: {
              version: 1,
              sessionId,
              runId: 'child',
              type: 'output',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'child-screenshot',
                title: 'Take screenshot',
                kind: 'other',
                status: 'completed',
                content: [toolImage()],
              },
            },
          },
        } as AcpSessionNotification);
        await host.flushACPUpdatesNow(sessionId);
        const history = await doc.sessionData.history.readAll();
        const task = history.flatMap(readItems).find((item) => item.type === 'subagent_task') as
          | { run?: { items: unknown[] } }
          | undefined;
        expect(task?.run?.items).toMatchObject([
          {
            toolCallId: 'child-screenshot',
            content: [
              {
                type: 'content',
                content: {
                  type: 'image',
                  _meta: { lody: { sessionImage: { imageId: 'generated-image' } } },
                },
              },
            ],
          },
        ]);
        expect(JSON.stringify(history)).not.toContain(screenshot);
      } finally {
        await destroyRepoOnRealTimers(repo);
      }
    });

    it('marks a tool image whose upload failed instead of dropping it', async () => {
      const { items, json } = await runToolWithImages({
        upload: async () => {
          throw new Error('Synthetic upload refused');
        },
      });
      const content = (items[0] as { content: unknown[] }).content;
      expect(content[0]).toEqual({
        type: 'content',
        content: {
          type: 'image',
          data: '',
          mimeType: 'image/png',
          _meta: { lody: { imageOmitted: true } },
        },
      });
      expect(json).not.toContain(screenshot);
    });

    it('keeps a tool image on this machine in a local-only workspace', async () => {
      const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lody-tool-images-'));
      const previous = process.env.LODY_DATA_DIR;
      process.env.LODY_DATA_DIR = dataDir;
      try {
        const { items, uploads } = await runToolWithImages({ localOnly: true });
        const image = (
          items[0] as { content: { content: { _meta?: { lody?: { sessionImage?: unknown } } } }[] }
        ).content[0].content._meta?.lody?.sessionImage as
          | { localImageId: string; transport: string; machineId: string }
          | undefined;
        expect(image).toMatchObject({
          transport: 'local',
          machineId: 'm-1',
          mimeType: 'image/png',
        });
        expect(uploads).toBe(0);
        const stored = await fs.promises.readdir(dataDir, { recursive: true });
        expect(stored.some((entry) => String(entry).includes(image?.localImageId ?? '?'))).toBe(
          true
        );
      } finally {
        if (previous === undefined) delete process.env.LODY_DATA_DIR;
        else process.env.LODY_DATA_DIR = previous;
        await fs.promises.rm(dataDir, { recursive: true, force: true });
      }
    });
  });

  it('isolates a malformed tool notification and continues flushing valid output', async () => {
    const sessionId = 'poison-session' as SessionId;
    const { repo, docs, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) throw new Error('Missing synthetic doc');
    const host = handler as unknown as {
      beginConversationTurn(id: SessionId): string;
      enqueueACPUpdate(id: SessionId, update: AcpSessionNotification): void;
      flushACPUpdatesNow(id: SessionId): Promise<void>;
      store: { get(id: SessionId): { acpUpdateBuffer: unknown[] } };
    };
    try {
      host.beginConversationTurn(sessionId);
      const text = (value: string): AcpSessionNotification => ({
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } },
      });
      host.enqueueACPUpdate(sessionId, text('before'));
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'bad-tool',
          title: 'Synthetic',
          kind: 'execute',
          status: 'in_progress',
          content: [{ type: 'content', content: { type: 'text', text: 42 } }],
        },
      } as unknown as AcpSessionNotification);
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'bad-location',
          title: 'Synthetic',
          kind: 'other',
          status: 'in_progress',
          locations: [{ path: 'synthetic.ts', line: 'invalid' }],
        },
      } as unknown as AcpSessionNotification);
      host.enqueueACPUpdate(sessionId, text('after'));
      await host.flushACPUpdatesNow(sessionId);
      expect(host.store.get(sessionId).acpUpdateBuffer).toEqual([]);
      expect(readItems((await doc.sessionData.history.readAll())[0])).toEqual([
        { type: 'text', text: 'beforeafter' },
      ]);
      host.enqueueACPUpdate(sessionId, text('later'));
      await host.flushACPUpdatesNow(sessionId);
      expect(readItems((await doc.sessionData.history.readAll())[0])).toEqual([
        { type: 'text', text: 'beforeafterlater' },
      ]);
      expect(host.store.get(sessionId).acpUpdateBuffer).toEqual([]);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('does not emit PostHog telemetry for out-of-turn, finalized-turn, or dropped invalid ACP updates', async () => {
    const sessionId = 'acp-no-diagnostic-telemetry' as SessionId;
    const { repo, docs, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) throw new Error('Missing synthetic doc');
    const host = handler as unknown as {
      store: SessionTransientStore;
      enqueueACPUpdate(id: SessionId, update: AcpSessionNotification): void;
      flushACPUpdatesNow(id: SessionId): Promise<void>;
    };
    const captureCliMock = vi.mocked(captureCli);
    captureCliMock.mockClear();

    const text = (value: string): AcpSessionNotification => ({
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } },
    });

    try {
      // Out-of-turn update with no active or finalized target: dropped silently without PostHog.
      host.enqueueACPUpdate(sessionId, text('orphan'));
      expect(host.store.get(sessionId).acpUpdateBuffer).toEqual([]);
      expect(captureCliMock).not.toHaveBeenCalled();

      // Active turn receives content, flushes, and becomes a finalized_turn target.
      host.store.beginTurn(sessionId, { turnId: 'turn-1' });
      host.enqueueACPUpdate(sessionId, text('initial '));
      await host.flushACPUpdatesNow(sessionId);
      host.store.markPromptReturned(sessionId, 'turn-1');
      const target = host.store.getCurrentACPUpdateTarget(sessionId);
      if (!target) throw new Error('Missing synthetic target');
      host.store.rememberFinalizedTurnForLateACPUpdates(sessionId, target);
      host.store.clearTurnState(sessionId);

      // Late update routed to finalized_turn + invalid notification dropped during history filtering.
      host.enqueueACPUpdate(sessionId, text('late'));
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'bad-tool',
          title: 'Synthetic',
          kind: 'execute',
          status: 'in_progress',
          content: [{ type: 'content', content: { type: 'text', text: 42 } }],
        },
      } as unknown as AcpSessionNotification);
      await host.flushACPUpdatesNow(sessionId);

      expect(readItems((await doc.sessionData.history.readAll())[0])).toEqual([
        { type: 'text', text: 'initial late' },
      ]);
      expect(captureCliMock).not.toHaveBeenCalled();
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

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

  const stalePrompts = [
    { resume: false },
    { resume: true },
    { resume: true, promptError: new RequestError(-32002, 'Session not found: acp-old') },
  ];
  it.each(stalePrompts)(
    'keeps a stale ACP retry in its unfinished turn (resume=$resume, error=$promptError)',
    async (options) => {
      const h = await createRecoveryHarness(options);
      const running = h.service.continueSession(h.message);
      try {
        await Promise.race([
          h.retryStarted.promise,
          running.then(() => {
            throw new Error('Turn ended before retry');
          }),
        ]);
        expect(h.submissions).toEqual(['old', 'replacement']);
        expect(h.originalSession.agentClient).toBeNull();
        expect(h.host.store.getCurrentACPUpdateTarget(h.sessionId)).toMatchObject({
          assistantEntryId: h.turnId,
          source: 'active_turn',
        });
        expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(true);
        expect(h.host.sessionActivePresence.getStatus(h.sessionId)).toEqual({ type: 'running' });
        expect((await h.doc.getMetaState())?.status).toEqual({ type: 'running' });
        h.emitText('replacement ');
        h.emitText('output');
        await h.host.flushACPUpdatesNow(h.sessionId);
        const history = await h.doc.sessionData.history.readAll();
        const assistant = history.find((entry) => entry.id === h.turnId);
        expect(assistant?.finished).not.toBe(true);
        expect(readItems(assistant)).toEqual([{ type: 'text', text: 'replacement output' }]);
        const view = createConversationViewFromReader(h.doc.sessionData.history, {
          sessionId: h.sessionId,
        });
        try {
          await vi.advanceTimersByTimeAsync(16);
          await view.ready;
          expect(resolveActiveAssistantTurnIdFromIndex(view)).toBe(h.turnId);
        } finally {
          view.dispose();
        }

        h.finishRetry.resolve();
        await running;
        const finished = await h.doc.sessionData.history.readAll();
        const finalEntry = finished.find((entry) => entry.id === h.turnId);
        expect(finalEntry?.finished).toBe(true);
        expect(readItems(finalEntry)).toEqual(readItems(assistant));
        expect(finished.find((entry) => entry.id === h.message.userTurnId)?.status).toBe('handled');
        expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(false);
        // Confirm that a successful replacement remains reusable after this turn.
        expect(h.manager.getSession(h.sessionId)?.acpSessionId).toBe('acp-replacement');
      } finally {
        h.finishRetry.resolve();
        await running;
        await h.close();
      }
    }
  );

  it.each([new Error('ACP connection closed'), new RequestError(-32603, 'Session not found')])(
    'retains failed stale cleanup until its existing owner can release it (%s)',
    async (promptError) => {
      const allowCleanup = Promise.withResolvers<void>();
      const cleanupRetried = Promise.withResolvers<void>();
      let firstCleanup = true;
      const h = await createRecoveryHarness({
        promptError,
        cleanup: async () => {
          if (firstCleanup) {
            firstCleanup = false;
            throw new Error('Synthetic process survivor');
          }
          cleanupRetried.resolve();
          await allowCleanup.promise;
        },
      });
      const running = h.service.continueSession(h.message);
      try {
        await Promise.race([
          cleanupRetried.promise,
          running.then(() => {
            throw new Error('Released without retrying failed cleanup');
          }),
        ]);
        // The first failure cannot authorize replacement; the finalizer retries the
        // real Session termination and keeps the visible execution until it settles.
        expect(h.submissions).toEqual(['old']);
        expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(true);
        expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(true);
        allowCleanup.resolve();
        await running;
        expect(h.submissions).toEqual(['old']);
        expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(false);
        expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(false);
        expect(h.originalSession.agentClient).toBeNull();
      } finally {
        allowCleanup.resolve();
        await running;
        await h.close();
      }
    }
  );

  it.each([
    { priorOutput: 'already streamed', retryError: undefined, submitted: ['old'] },
    {
      priorOutput: undefined,
      retryError: new Error('ACP connection closed'),
      submitted: ['old', 'replacement'],
    },
  ])('does not replay after output or retry a second time ($submitted)', async (options) => {
    vi.useRealTimers();
    const h = await createRecoveryHarness(options);
    try {
      await h.service.continueSession(h.message);
      await h.service.drainInboxExecutions();
      expect(h.submissions).toEqual(options.submitted);
      expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(false);
      if (options.priorOutput)
        expect(
          readItems(
            (await h.doc.sessionData.history.readAll()).find((entry) => entry.id === h.turnId)
          )
        ).toContainEqual({ type: 'text', text: options.priorOutput });
    } finally {
      await h.close();
    }
  });

  it.each([false, true])(
    'terminates stale ACP router on non-retryable -32002 (bookkeepingRejects=%s)',
    async (bookkeepingRejects) => {
      vi.useRealTimers();
      const h = await createRecoveryHarness({
        resume: true,
        priorOutput: 'partial before loss',
        promptError: new RequestError(-32002, 'Session not found: acp-old'),
      });
      try {
        if (bookkeepingRejects) {
          vi.spyOn(
            h.service as unknown as Record<'markTurnFailed', () => Promise<void>>,
            'markTurnFailed'
          ).mockRejectedValueOnce(new Error('synthetic bookkeeping failure'));
        }
        await h.service.continueSession(h.message).catch(() => {});
        await h.service.drainInboxExecutions();
        expect([
          h.submissions,
          h.originalSession.agentClient,
          h.manager.getSession(h.sessionId),
        ]).toEqual([['old'], null, null]);
        if (!bookkeepingRejects) {
          expect((await h.doc.sessionData.history.readAll()).flatMap(readItems)).toContainEqual(
            expect.objectContaining({
              type: 'system_notice',
              name: 'chat_failed',
              meta: expect.objectContaining({ reason: 'agent_disconnected' }),
            })
          );
        }
      } finally {
        await h.close();
      }
    }
  );

  it('cancels and drains the replacement prompt after stale recovery', async () => {
    const h = await createRecoveryHarness({ resume: true });
    const running = h.service.continueSession(h.message);
    try {
      await Promise.race([
        h.retryStarted.promise,
        running.then(() => {
          throw new Error('Turn ended before retry');
        }),
      ]);
      h.manager.emit('onContextWindowUsageUpdate', h.sessionId, { size: 100_000, used: 1000 });
      h.manager.emit('onContextWindowUsageUpdate', h.sessionId, { size: 100_000, used: 1001 });
      await h.service.cancelSession({
        type: 'session/cancel',
        sessionId: h.sessionId,
        turnId: h.turnId,
        machineId: 'm-1',
        workspaceId: 'ws-1' as WorkspaceId,
      });
      // Cancel acknowledgement is distinct from completion of the raw prompt.
      // Its request is admitted synchronously, before the cancellation RPC returns.
      expect(h.manager.getSession(h.sessionId)?.agentClient?.cancel).toHaveBeenCalledWith(
        'acp-replacement'
      );
      expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(true);
      h.finishRetry.resolve();
      await running;
      expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(false);
      expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(false);
      expect((await h.doc.getMetaState())?.contextWindowUsage).toEqual({
        size: 100_000,
        used: 1001,
      });
      expect(
        (await h.doc.sessionData.history.readAll()).find(
          (entry) => entry.id === h.message.userTurnId
        )?.status
      ).toBe('canceled');
    } finally {
      h.finishRetry.resolve();
      await running;
      await h.close();
    }
  });

  it('joins stale retirement after Stop without starting a replacement', async () => {
    const allowCleanup = Promise.withResolvers<void>();
    const h = await createRecoveryHarness({
      promptError: new RequestError(-32603, 'Session not found'),
      cleanup: () => allowCleanup.promise,
    });
    const running = h.service.continueSession(h.message);
    try {
      await h.cleanupStarted.promise;
      await h.service.cancelSession({
        type: 'session/cancel',
        sessionId: h.sessionId,
        turnId: h.turnId,
        machineId: 'm-1',
        workspaceId: 'ws-1' as WorkspaceId,
      });
      expect(h.submissions).toEqual(['old']);
      expect(h.host.sessionActivePresence.has(h.sessionId)).toBe(true);
      allowCleanup.resolve();
      await running;
      expect(h.submissions).toEqual(['old']);
      expect(h.service.getExecutionSnapshot(h.sessionId).hasActiveTurn).toBe(false);
      expect(
        (await h.doc.sessionData.history.readAll()).find(
          (entry) => entry.id === h.message.userTurnId
        )?.status
      ).toBe('canceled');
    } finally {
      allowCleanup.resolve();
      await running;
      await h.close();
    }
  });

  it('waits for the initial 10ms batch window before flushing ACP updates', async () => {
    const sessionId = 's-1' as SessionId;
    const { repo, docs, workspaceDocument, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) {
      throw new Error(`Missing session doc for ${sessionId}`);
    }

    try {
      const host = handler as unknown as {
        beginConversationTurn(sessionId: SessionId): string;
        enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
      };

      host.beginConversationTurn(sessionId);
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      });
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ' world' },
        },
      });

      expect(workspaceDocument.getOrCreateSessionDoc).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5);

      expect(workspaceDocument.getOrCreateSessionDoc).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(10);

      expect(workspaceDocument.getOrCreateSessionDoc).toHaveBeenCalledTimes(1);

      const history = await doc.sessionData.history.readAll();
      const entry = history[0];
      const items = readItems(entry);
      expect(items).toEqual([{ type: 'text', text: 'hello world' }]);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('uses a longer batch window after the first ACP flush in a turn', async () => {
    const sessionId = 's-1' as SessionId;
    const { repo, docs, workspaceDocument, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) {
      throw new Error(`Missing session doc for ${sessionId}`);
    }

    try {
      const host = handler as unknown as {
        beginConversationTurn(sessionId: SessionId): string;
        enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
      };

      host.beginConversationTurn(sessionId);
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      });

      await vi.advanceTimersByTimeAsync(15);
      expect(workspaceDocument.getOrCreateSessionDoc).toHaveBeenCalledTimes(1);

      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ' again' },
        },
      });

      await vi.advanceTimersByTimeAsync(90);
      expect(workspaceDocument.getOrCreateSessionDoc).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(15);
      expect(workspaceDocument.getOrCreateSessionDoc).toHaveBeenCalledTimes(2);

      const history = await doc.sessionData.history.readAll();
      expect(readItems(history[0])).toEqual([{ type: 'text', text: 'hello again' }]);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it.each(['ordinary', 'watchdog', 'missing receipt'] as const)(
    'flushes pending text once and attributes late text to the finalized turn (%s)',
    async (source) => {
      const sessionId = 'late-output' as SessionId;
      const { repo, docs, handler } = await createHandlerHarness([sessionId]);
      const doc = docs.get(sessionId)!;
      const enqueue = (text: string) =>
        handler['enqueueACPUpdate'](sessionId, {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        });
      const input = source === 'ordinary' ? undefined : 'watchdog:child:input:stalled';
      try {
        await repo.upsertDocMeta(getSessionRoomId(sessionId), {
          bot: input ? { version: 1 } : undefined,
          queuePromotionLedger:
            input && source === 'watchdog'
              ? {
                  [input]: {
                    userTurnId: input,
                    state: 'queue_consumed',
                    queueCid: 'wake',
                    updatedAt: 1,
                  },
                }
              : {},
          unreadMessageAt: 10,
        });
        const id = handler['beginConversationTurn'](sessionId, input);
        enqueue('pending');
        expect(await doc.sessionData.history.readAll()).toEqual([]);
        await handler['finalizeACPState'](sessionId, input ? id : undefined);
        expect(await doc.sessionData.history.readAll()).toMatchObject([
          {
            id,
            finished: true,
            endedAt: expect.any(Number),
            items: [{ type: 'text', text: 'pending' }],
          },
        ]);
        await vi.advanceTimersByTimeAsync(250);
        enqueue(' late');
        await handler['flushACPUpdatesNow'](sessionId);
        expect(await doc.sessionData.history.readAll()).toMatchObject([
          { id, items: [{ type: 'text', text: 'pending late' }] },
        ]);
        const meta = await doc.getMetaState();
        expect(meta?.lastMessageAt).toBeGreaterThan(10);
        expect(meta?.unreadMessageAt).toBe(source === 'watchdog' ? 10 : meta?.lastMessageAt);
      } finally {
        await destroyRepoOnRealTimers(repo);
      }
    }
  );

  it.each([
    {
      name: 'activity-reporting agent resets GC clock on late output without synthesizing late presence',
      reportsSessionActivity: true,
      update: {
        sessionUpdate: 'agent_message_chunk' as const,
        content: { type: 'text' as const, text: 'after the background task' },
      },
      restartsClock: true,
      activatesLatePresence: false,
    },
    {
      name: 'non-activity-reporting agent resets GC clock and activates bounded late presence on visible late output',
      reportsSessionActivity: false,
      update: {
        sessionUpdate: 'tool_call' as const,
        toolCallId: 'late-tool-1',
        title: 'Edit file',
        status: 'in_progress' as const,
      },
      restartsClock: true,
      activatesLatePresence: true,
    },
    {
      name: 'non-activity-reporting agent ignores non-visible late metadata updates for GC clock and presence',
      reportsSessionActivity: false,
      update: {
        sessionUpdate: 'available_commands_update' as const,
        availableCommands: [{ name: 'help', description: 'Help' }],
      },
      restartsClock: false,
      activatesLatePresence: false,
    },
  ])(
    'post-turn output policy: $name',
    async ({ reportsSessionActivity, update, restartsClock, activatesLatePresence }) => {
      const sessionId = 'late-output-activity' as SessionId;
      const { repo, handler, sessionManagerMock } = await createHandlerHarness([sessionId]);
      sessionManagerMock.getSession.mockImplementation(
        () =>
          ({
            hasLiveAgentProcess: () => true,
            agentClient: {
              reportsSessionActivity: () => reportsSessionActivity,
              getNativeWork: () => null,
            },
          }) as never
      );
      const host = handler as unknown as {
        beginConversationTurn(sessionId: SessionId): string;
        enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
        finalizeACPState(sessionId: SessionId, turnId?: string): Promise<void>;
        clearSessionActivePresence(sessionId: SessionId): void;
      };
      const text = (value: string): AcpSessionNotification => ({
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } },
      });

      try {
        const turnId = host.beginConversationTurn(sessionId);
        const beforeOutput = handler.getLastActivity(sessionId);
        await vi.advanceTimersByTimeAsync(1_000);
        // The open turn already keeps the session from GC.
        host.enqueueACPUpdate(sessionId, text('during the turn'));
        expect(handler.getLastActivity(sessionId)).toBe(beforeOutput);
        await host.finalizeACPState(sessionId, turnId);

        // Agent was woken later by a finished background task or subagent.
        await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
        host.enqueueACPUpdate(sessionId, { sessionId, update });
        expect(handler.getLastActivity(sessionId)).toBe(restartsClock ? Date.now() : beforeOutput);
        expect(handler.getSessionMonitorState(sessionId).status).toBe(
          activatesLatePresence ? 'running' : 'idle'
        );
        expect(handler.getNativeWork(sessionId)).toBe(activatesLatePresence ? 'running' : null);

        if (activatesLatePresence) {
          host.clearSessionActivePresence(sessionId);
          expect(handler.getSessionMonitorState(sessionId).status).toBe('idle');
          expect(handler.getNativeWork(sessionId)).toBeNull();
        }
      } finally {
        await destroyRepoOnRealTimers(repo);
      }
    }
  );

  it('persists native Antigravity tool identity through start, completion and reopen', async () => {
    vi.useRealTimers();
    const sessionId = 'agy-tools' as SessionId;
    const { repo, docs, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) throw new Error('Missing tool doc');
    const host = handler as unknown as {
      beginConversationTurn(id: SessionId): string;
      enqueueACPUpdate(id: SessionId, update: AcpSessionNotification): void;
      flushACPUpdatesNow(id: SessionId): Promise<void>;
    };
    const client = new AgentClient({
      sessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      agentConfig: { cliType: 'builtin', agentType: 'antigravity' },
      onUpdateMessage: (update) => host.enqueueACPUpdate(sessionId, update),
    });
    (client as unknown as { acpSessionId: ACPSessionId }).acpSessionId = 'native' as ACPSessionId;
    try {
      const turnId = host.beginConversationTurn(sessionId);
      for (const [name, kind, title] of [
        ['search_web', 'search', 'Search public documentation'],
        ['invoke_subagent', 'other', 'Run invoke_subagent'],
      ] as const) {
        const update = {
          toolCallId: name,
          name,
          args: { query: 'synthetic example' },
          rawInput: { query: 'synthetic example' },
          kind,
          title,
        };
        await client.sessionUpdate({
          sessionId: 'native',
          update: { ...update, sessionUpdate: 'tool_call', status: 'in_progress' },
        });
        await host.flushACPUpdatesNow(sessionId);
        expect(
          readItems((await doc.sessionData.history.readAll()).find((t) => t.id === turnId))
        ).toContainEqual(
          expect.objectContaining({ toolCallId: name, toolName: name, status: 'in_progress' })
        );
        await client.sessionUpdate({
          sessionId: 'native',
          update: { ...update, sessionUpdate: 'tool_call_update', status: 'completed' },
        });
      }
      await host.flushACPUpdatesNow(sessionId);
      const reopened = new SessionDocument(repo, sessionId, async () => {});
      await reopened.initOffline({ history: [] });
      const items = readItems(
        (await reopened.sessionData.history.readAll()).find((t) => t.id === turnId)
      );
      expect(items).toEqual([
        expect.objectContaining({
          type: 'tool_call',
          toolName: 'search_web',
          kind: 'search',
          status: 'completed',
        }),
        expect.objectContaining({
          type: 'tool_call',
          toolName: 'invoke_subagent',
          status: 'completed',
        }),
      ]);
      expect(items.some((item) => item.type === 'subagent_task')).toBe(false);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('bounds global context usage writes during a minute of streaming and flushes the exact final value', async () => {
    const h = await createContextUsageHarness();
    const { sessionId, host, repo, docs, contextWrites } = h;
    try {
      const turnId = host.beginConversationTurn(sessionId);
      for (let i = 0; i < 150; i++) {
        await h.emitUsage({ size: 100_000, used: 1000 + i * 100 });
        await vi.advanceTimersByTimeAsync(400);
      }
      expect(contextWrites()).toHaveLength(7);
      expect(
        (await repo.getDocMeta(getSessionRoomId(sessionId)))?.meta?.contextWindowUsage
      ).toEqual({
        size: 100_000,
        used: 15_900,
      });
      host.enqueueContextWindowUsageUpdate(sessionId, { size: 100_000, used: 15_999 });
      await host.finalizeACPState(sessionId, turnId);
      expect(contextWrites()).toHaveLength(8);
      expect((await docs.get(sessionId)?.getMetaState())?.contextWindowUsage).toEqual({
        size: 100_000,
        used: 15_999,
      });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(contextWrites()).toHaveLength(8);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it.each([100_000, 1_000_000])(
    'keeps small deltas buffered and accumulates them against the last write (size %i)',
    async (size) => {
      const h = await createContextUsageHarness();
      const threshold = Math.max(1024, size * 0.01);
      try {
        await h.emitUsage({ size, used: 0 });
        await h.drain();
        expect(await h.readUsage()).toEqual({ size, used: 0 });
        await h.emitUsage({ size, used: threshold - 1 });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await h.readUsage()).toEqual({ size, used: 0 });
        expect(h.contextWrites()).toHaveLength(1);
        await h.emitUsage({ size, used: threshold });
        await h.drain();
        expect(await h.readUsage()).toEqual({ size, used: threshold });
        await h.emitUsage({ size, used: threshold + 1 });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(h.contextWrites()).toHaveLength(2);
        await h.host.flushSessionContextWindowUsage(h.sessionId);
        expect(await h.readUsage()).toEqual({ size, used: threshold + 1 });
        // Capacity changes bypass the delta threshold. Large compaction drops
        // also publish, with both respecting the running interval.
        await h.emitUsage({ size: size / 2, used: threshold + 1 });
        await vi.advanceTimersByTimeAsync(9999);
        expect(await h.readUsage()).toEqual({ size, used: threshold + 1 });
        await vi.advanceTimersByTimeAsync(1);
        expect(await h.readUsage()).toEqual({ size: size / 2, used: threshold + 1 });
        await h.emitUsage({ size: size / 2, used: 0 });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await h.readUsage()).toEqual({ size: size / 2, used: 0 });
      } finally {
        await destroyRepoOnRealTimers(h.repo);
      }
    }
  );

  it('keeps the exact final context value after a delayed intermediate write', async () => {
    const h = await createContextUsageHarness();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const persist = h.doc.setContextWindowUsage.bind(h.doc);
    vi.spyOn(h.doc, 'setContextWindowUsage').mockImplementationOnce(async (usage) => {
      started.resolve();
      await release.promise;
      await persist(usage);
    });
    let flush: Promise<void> | undefined;
    try {
      await h.emitUsage({ size: 100_000, used: 1000 });
      await started.promise;
      await h.emitUsage({ size: 100_000, used: 1001 });
      flush = h.host.flushSessionContextWindowUsage(h.sessionId);
      await vi.advanceTimersByTimeAsync(0);
      expect(await h.readUsage()).toBeUndefined();
      release.resolve();
      await flush;
      expect(await h.readUsage()).toEqual({ size: 100_000, used: 1001 });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await h.readUsage()).toEqual({ size: 100_000, used: 1001 });
    } finally {
      release.resolve();
      await flush;
      await destroyRepoOnRealTimers(h.repo);
    }
  });

  it('allows the next context update to retry a failed first write', async () => {
    const h = await createContextUsageHarness();
    vi.spyOn(h.doc, 'setContextWindowUsage').mockRejectedValueOnce(
      new Error('synthetic write failure')
    );
    try {
      h.host.enqueueContextWindowUsageUpdate(h.sessionId, { size: NaN, used: 0 });
      await h.emitUsage({ size: 100_000, used: 1000 });
      await h.drain();
      expect(await h.readUsage()).toBeUndefined();
      await h.emitUsage({ size: 100_000, used: 1001 });
      await h.drain();
      expect(await h.readUsage()).toEqual({ size: 100_000, used: 1001 });
    } finally {
      await destroyRepoOnRealTimers(h.repo);
    }
  });

  it('flushes sub-threshold context usage before entering permission wait', async () => {
    const h = await createContextUsageHarness();
    let permission: Promise<unknown> | undefined;
    const turnId = h.host.beginConversationTurn(h.sessionId);
    try {
      h.host.enqueueACPUpdate(h.sessionId, {
        sessionId: h.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Checking a file' },
        },
      });
      await h.host.flushACPUpdatesNow(h.sessionId);
      await h.emitUsage({ size: 100_000, used: 1000 });
      await h.drain();
      await h.emitUsage({ size: 100_000, used: 1001 });
      permission = h.host.handleAgentPermissionRequest(h.sessionId, 'context-permission', {
        sessionId: 'native',
        options: [{ kind: 'allow_once', optionId: 'allow', name: 'Allow' }],
        toolCall: {
          toolCallId: 'context-tool',
          title: 'Read synthetic file',
          kind: 'read',
          status: 'in_progress',
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(await h.readUsage()).toEqual({ size: 100_000, used: 1001 });
      expect((await h.doc.getStatus())?.type).toBe('requestPermission');
      await h.host.finalizeACPState(h.sessionId, turnId);
      await expect(permission).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    } finally {
      await h.host.finalizeACPState(h.sessionId, turnId);
      await permission;
      await destroyRepoOnRealTimers(h.repo);
    }
  });

  it('persists Antigravity context occupancy and capacity for the composer, including zero and compaction', async () => {
    vi.useRealTimers();
    const sessionId = 'agy-context' as SessionId;
    const { repo, docs, handler, sessionManager } = await createHandlerHarness(
      [sessionId],
      (logger, document) =>
        new SessionManager(logger, 't', 'm-1' as MachineId, 'ws-1' as WorkspaceId, document, {
          cloudPort: createTestCloudPort(),
        })
    );
    const doc = docs.get(sessionId);
    if (!doc) throw new Error('Missing context doc');
    const host = handler as unknown as {
      setupSessionEventHandlers(): void;
      flushSessionContextWindowUsage(id: SessionId): Promise<void>;
    };
    host.setupSessionEventHandlers();
    const client = new AgentClient({
      sessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      agentConfig: { cliType: 'builtin', agentType: 'antigravity' },
      onUpdateMessage: () => {},
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      onContextWindowUsageUpdate: (usage) =>
        sessionManager.emit('onContextWindowUsageUpdate', sessionId, usage),
    });
    try {
      for (const context of [
        { size: 1048576, used: 0 },
        { size: 1048576, used: 12000 },
        { size: 524288, used: 4000 },
      ]) {
        await client.sessionUpdate({
          sessionId: 'native',
          update: { sessionUpdate: 'usage_update', ...context },
        } as never);
        await host.flushSessionContextWindowUsage(sessionId);
        const meta = await doc.getMetaState();
        expect(meta?.contextWindowUsage).toEqual(context);
        const stored = await repo.getDocMeta(getSessionRoomId(sessionId));
        expect(stored?.meta?.contextWindowUsage).toEqual(context);
        expect(getContextWindowUsageData(meta?.contextWindowUsage)).toMatchObject({
          usedTokens: context.used,
          contextWindow: context.size,
          remainingTokens: context.size - context.used,
        });
      }
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it.each(['plaintext', 'e2ee-own', 'e2ee-other'] as const)(
    'routes custom ACP usage with its accounting identity and safe user attribution (%s)',
    async (mode) => {
      vi.useRealTimers();
      const sessionId = 'custom-usage' as SessionId;
      const { repo, docs, handler } = await createHandlerHarness([sessionId]);
      const doc = docs.get(sessionId);
      if (!doc) throw new Error('Missing session doc');
      const recorded: unknown[] = [];
      Object.assign(handler, {
        encryptedAttachments: mode !== 'plaintext',
        cloudPort: createTestCloudPort({
          identity: { userId: mode === 'e2ee-other' ? 'other' : 'author' },
        }),
        usageTrackingService: {
          recordSessionUsageUpdate: (input: unknown) => recorded.push(input),
          flushSessionUsage: async () => {},
          flushWorkspaceUsage: async () => {},
        },
      });
      const host = handler as unknown as {
        handleUsageUpdate(
          sessionId: SessionId,
          accountingId: string,
          update: SessionUsageUpdate
        ): Promise<void>;
      };
      const usage = { inputTokens: 12, outputTokens: 3, cacheReadInputTokens: 0, costUSD: 0.42 };
      const update = { sessionId: 'native', usage, modelUsage: { model: usage } };
      try {
        await repo.upsertDocMeta(getSessionRoomId(sessionId), {
          id: sessionId,
          machineId: 'm-1',
          userId: 'u-1',
          cliType: 'custom',
          agentType: 'custom-123e4567-e89b-12d3-a456-426614174000',
        });
        await doc.sessionData.commands.applyHistoryAction({
          kind: 'upsert-turn',
          turn: {
            id: 'user-turn',
            role: 'user',
            userId: 'author',
            status: 'handled',
            read: true,
            timestamp: '2026-10-17T00:00:00.000Z',
            items: [],
          } as SessionHistoryInput,
        });
        await host.handleUsageUpdate(sessionId, 'native:scope:one', update);
        expect(recorded).toEqual(
          mode === 'e2ee-other'
            ? []
            : [
                {
                  workspaceId: 'ws-1',
                  sessionId,
                  acpSessionId: 'native:scope:one',
                  userId: 'author',
                  machineId: 'm-1',
                  cliType: 'custom',
                  update,
                },
              ]
        );
      } finally {
        await destroyRepoOnRealTimers(repo);
      }
    }
  );

  it('flushes staged workspace usage when Streams comes online without touching other workspaces or running after cleanup', async () => {
    vi.useRealTimers();
    const persisted: Array<{ workspaceId: string; sessionId: string; inputTokens: number }> = [];
    const usageService = new UsageTrackingService({
      convexUrl: 'https://synthetic.convex.cloud',
      cliToken: 'synthetic',
      logger: createSilentLogger(),
    });
    const usagePort: CloudUsagePort = {
      recordSessionUsageUpdate: (input) =>
        usageService.recordSessionUsageUpdate({
          ...input,
          cliType: input.cliType as 'claude' | 'custom',
          update: input.update as SessionUsageUpdate,
        }),
      flushSessionUsage: async (id) => await usageService.flushSessionUsage(id),
      flushWorkspaceUsage: async (wsId) => await usageService.flushWorkspaceUsage(wsId),
    };

    let online = false;
    const sessionId = 'offline-usage-session' as SessionId;
    const { repo, handler, streamsOnlineListeners, emitStreamsOnline } = await createHandlerHarness(
      [sessionId],
      undefined,
      {
        workspaceId: 'ws-1' as WorkspaceId,
        usage: usagePort,
        isTransportConnected: () => online,
      }
    );

    const makeUpdate = (tokens: number): SessionUsageUpdate => {
      const counters = { inputTokens: tokens, outputTokens: 5, cacheReadInputTokens: 0 };
      return { sessionId: 'acp-1', usage: counters, modelUsage: { synthetic: { ...counters } } };
    };

    const mutationSpy = vi
      .spyOn(ConvexHttpClient.prototype, 'mutation')
      .mockImplementation(async (_method, args) => {
        const payload = args as {
          workspaceId: string;
          sessionId: string;
          usage: { inputTokens: number };
        };
        persisted.push({
          workspaceId: payload.workspaceId,
          sessionId: payload.sessionId,
          inputTokens: payload.usage.inputTokens,
        });
        return { success: true };
      });

    try {
      usagePort.recordSessionUsageUpdate({
        workspaceId: 'ws-1' as WorkspaceId,
        sessionId,
        acpSessionId: 'acp-1',
        userId: 'u-1',
        machineId: 'm-1' as MachineId,
        cliType: 'claude',
        update: makeUpdate(120),
      });
      usagePort.recordSessionUsageUpdate({
        workspaceId: 'ws-2' as WorkspaceId,
        sessionId: 'other-ws-session' as SessionId,
        acpSessionId: 'acp-2',
        userId: 'u-1',
        machineId: 'm-1' as MachineId,
        cliType: 'claude',
        update: makeUpdate(999),
      });

      const host = handler as unknown as {
        flushSessionUsage(id: SessionId): Promise<void>;
      };
      await host.flushSessionUsage(sessionId);
      expect(persisted).toEqual([]);

      emitStreamsOnline('meta-room-detached');
      await Promise.resolve();
      expect(persisted).toEqual([]);

      online = true;
      emitStreamsOnline('meta-room-joined');
      await vi.waitFor(() => {
        expect(persisted).toEqual([{ workspaceId: 'ws-1', sessionId, inputTokens: 120 }]);
      });

      await handler.cleanup();
      expect(streamsOnlineListeners.size).toBe(0);

      usagePort.recordSessionUsageUpdate({
        workspaceId: 'ws-1' as WorkspaceId,
        sessionId,
        acpSessionId: 'acp-1',
        userId: 'u-1',
        machineId: 'm-1' as MachineId,
        cliType: 'claude',
        update: makeUpdate(240),
      });
      emitStreamsOnline('meta-room-joined');
      await Promise.resolve();
      expect(persisted).toHaveLength(1);
    } finally {
      mutationSpy.mockRestore();
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('drains pending usage handlers and flushes workspace usage during online cleanup before closing stores', async () => {
    vi.useRealTimers();
    const events: string[] = [];
    const pendingHandler = Promise.withResolvers<void>();
    const sessionId = 'cleanup-active-session' as SessionId;
    const usagePort: CloudUsagePort = {
      recordSessionUsageUpdate: () => {},
      flushSessionUsage: async () => {},
      flushWorkspaceUsage: async (wsId) => {
        events.push(`flushWorkspaceUsage:${wsId}`);
      },
    };
    const { repo, handler, sessionManagerMock } = await createHandlerHarness(
      [sessionId],
      undefined,
      {
        workspaceId: 'ws-1' as WorkspaceId,
        usage: usagePort,
        isTransportConnected: () => true,
      }
    );
    sessionManagerMock.cleanUp.mockImplementation(
      async (opts?: { keepWorkspaceDocumentOpen?: boolean }) => {
        events.push(
          opts?.keepWorkspaceDocumentOpen
            ? 'sessionManager.cleanUp:keepOpen'
            : 'sessionManager.cleanUp:final'
        );
      }
    );

    const host = handler as unknown as { store: SessionTransientStore };
    const stagedTask = pendingHandler.promise.then(() => {
      events.push('pendingUsageHandler:settled');
    });
    host.store.get(sessionId).pendingUsageHandlers.add(stagedTask);
    void stagedTask.finally(() => {
      host.store.get(sessionId).pendingUsageHandlers.delete(stagedTask);
    });

    try {
      const cleanupPromise = handler.cleanup();
      await vi.waitFor(() => {
        expect(events).toContain('sessionManager.cleanUp:keepOpen');
      });
      expect(events).not.toContain('flushWorkspaceUsage:ws-1');
      pendingHandler.resolve();
      await cleanupPromise;

      expect(events).toEqual([
        'sessionManager.cleanUp:keepOpen',
        'pendingUsageHandler:settled',
        'flushWorkspaceUsage:ws-1',
        'sessionManager.cleanUp:final',
      ]);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('skips cleanup usage flush while offline and bounds a hung flush so shutdown finishes cleanly', async () => {
    vi.useRealTimers();
    const offlineFlushes: WorkspaceId[] = [];
    const offlineHarness = await createHandlerHarness([], undefined, {
      workspaceId: 'ws-offline' as WorkspaceId,
      usage: {
        recordSessionUsageUpdate: () => {},
        flushSessionUsage: async () => {},
        flushWorkspaceUsage: async (wsId) => {
          offlineFlushes.push(wsId);
        },
      },
      isTransportConnected: () => false,
    });
    try {
      await offlineHarness.handler.cleanup();
      expect(offlineFlushes).toEqual([]);
    } finally {
      await destroyRepoOnRealTimers(offlineHarness.repo);
    }

    const hungFlush = Promise.withResolvers<void>();
    const flushStarted = Promise.withResolvers<void>();
    const hungHarness = await createHandlerHarness([], undefined, {
      workspaceId: 'ws-hung' as WorkspaceId,
      usage: {
        recordSessionUsageUpdate: () => {},
        flushSessionUsage: async () => {},
        flushWorkspaceUsage: async () => {
          flushStarted.resolve();
          await hungFlush.promise;
        },
      },
      isTransportConnected: () => true,
    });

    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let cleanupDone = false;
      const cleanupPromise = hungHarness.handler.cleanup().then(() => {
        cleanupDone = true;
      });
      await flushStarted.promise;
      await vi.advanceTimersByTimeAsync(1_999);
      expect(cleanupDone).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await cleanupPromise;
      expect(cleanupDone).toBe(true);
      expect(hungHarness.sessionManagerMock.cleanUp).toHaveBeenLastCalledWith();

      hungFlush.reject(new Error('late rejection after cleanup timeout'));
      await Promise.resolve();
    } finally {
      await destroyRepoOnRealTimers(hungHarness.repo);
    }
  });

  it('records each turn its own token usage deltas, including late reports', async () => {
    vi.useRealTimers();
    const sessionId = 'turn-token-usage' as SessionId;
    const { repo, docs, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) throw new Error(`Missing session doc for ${sessionId}`);
    const host = handler as unknown as {
      beginConversationTurn(sessionId: SessionId): string;
      createAssistantEntryForTurn(
        sessionId: SessionId,
        sessionDoc: SessionDocument,
        turnId: string
      ): Promise<void>;
      finalizeACPState(sessionId: SessionId, turnId?: string): Promise<void>;
      recordTurnTokenUsage(
        sessionId: SessionId,
        update: SessionUsageUpdate
      ): Promise<void> | undefined;
    };
    const row = (inputTokens: number, cacheReadInputTokens: number) => ({
      inputTokens,
      outputTokens: 20,
      cacheReadInputTokens,
      cacheCreationInputTokens: 5,
      reasoningOutputTokens: 7,
    });
    // Cumulative modelUsage is deliberately large: only `delta` is attributed.
    const report = (delta?: ReturnType<typeof row>): SessionUsageUpdate => ({
      sessionId,
      usage: row(1, 1),
      modelUsage: { model: row(900_000, 900_000) },
      ...(delta ? { delta: { usage: delta, modelUsage: { model: delta } } } : {}),
    });

    try {
      const first = host.beginConversationTurn(sessionId);
      await host.createAssistantEntryForTurn(sessionId, doc, first);
      await host.recordTurnTokenUsage(sessionId, report(row(100, 1000)));
      await host.recordTurnTokenUsage(sessionId, report(row(50, 2000)));
      await host.recordTurnTokenUsage(sessionId, report());
      await host.finalizeACPState(sessionId, first);
      // Background work reporting after the turn ended belongs to that turn.
      await host.recordTurnTokenUsage(sessionId, report(row(10, 0)));

      const second = host.beginConversationTurn(sessionId);
      await host.createAssistantEntryForTurn(sessionId, doc, second);
      await host.recordTurnTokenUsage(sessionId, report(row(3, 4)));
      await host.finalizeACPState(sessionId, second);

      const reopened = new SessionDocument(repo, sessionId, async () => {});
      await reopened.initOffline({ history: [] });
      const history = await reopened.sessionData.history.readAll();
      expect(history.find((entry) => entry.id === first)?.tokenUsage).toEqual({
        inputTokens: 160,
        outputTokens: 60,
        cacheReadInputTokens: 3000,
        cacheCreationInputTokens: 15,
        reasoningOutputTokens: 21,
        costUSD: null,
      });
      expect(history.find((entry) => entry.id === second)?.tokenUsage).toMatchObject({
        inputTokens: 3,
        cacheReadInputTokens: 4,
      });
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('settles an open compaction across finalization, reload, and later activity', async () => {
    vi.useRealTimers();
    const sessionId = 'compaction-lifecycle' as SessionId;
    const { repo, docs, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) throw new Error(`Missing session doc for ${sessionId}`);
    const host = handler as unknown as {
      beginConversationTurn(sessionId: SessionId): string;
      enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
      flushACPUpdatesNow(sessionId: SessionId): Promise<void>;
      finalizeACPState(sessionId: SessionId, turnId?: string): Promise<void>;
    };
    const findCompaction = (history: SessionHistoryInput[], toolCallId: string) =>
      history
        .flatMap((entry) => readItems(entry))
        .find(
          (item) =>
            item.type === 'tool_call' &&
            item.activityKind === 'context_compaction' &&
            item.toolCallId === toolCallId
        );

    try {
      const turnId = host.beginConversationTurn(sessionId);
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'compact-1',
          title: 'Context compacting',
          status: 'in_progress',
          _meta: { contextCompaction: true },
        },
      });
      await host.flushACPUpdatesNow(sessionId);
      expect(isSessionContextCompacting(await doc.sessionData.history.readAll())).toBe(true);

      // Nothing after the turn boundary can carry `compact-1` to a terminal
      // status, so finalization owns it: the durable record must not reload as
      // a compaction that is still running. Repeating the call is a no-op.
      await host.finalizeACPState(sessionId, turnId);
      await host.finalizeACPState(sessionId, turnId);

      const reopened = new SessionDocument(repo, sessionId, async () => {});
      await reopened.initOffline({ history: [] });
      const reloadedHistory = await reopened.sessionData.history.readAll();
      const reloadedTurn = reloadedHistory.find((entry) => entry.id === turnId);
      expect(reloadedTurn?.finished).toBe(true);
      expect(findCompaction(reloadedHistory, 'compact-1')).toMatchObject({ status: 'failed' });
      expect(isSessionContextCompacting(reloadedHistory)).toBe(false);

      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'compact-1',
          status: 'completed',
          _meta: { contextCompaction: true },
        },
      });
      await host.flushACPUpdatesNow(sessionId);
      const completedHistory = await doc.sessionData.history.readAll();
      const completedCompaction = findCompaction(completedHistory, 'compact-1');
      expect(completedCompaction).toMatchObject({ status: 'completed' });
      if (!completedCompaction || completedCompaction.type !== 'tool_call') {
        throw new Error('Missing completed context compaction');
      }
      expect(isSessionContextCompacting(completedHistory)).toBe(false);

      const nextTurnId = host.beginConversationTurn(sessionId);
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'compact-2',
          title: 'Context compacting',
          status: 'in_progress',
          _meta: { contextCompaction: true },
        },
      });
      await host.flushACPUpdatesNow(sessionId);
      const nextHistory = await doc.sessionData.history.readAll();
      expect(nextTurnId).not.toBe(turnId);
      expect(findCompaction(nextHistory, 'compact-2')).toMatchObject({ status: 'in_progress' });
      expect(isSessionContextCompacting(nextHistory)).toBe(true);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('persists updates buffered during the finalization tail instead of dropping them', async () => {
    const sessionId = 's-1' as SessionId;
    const { repo, docs, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) {
      throw new Error(`Missing session doc for ${sessionId}`);
    }

    try {
      const host = handler as unknown as {
        beginConversationTurn(sessionId: SessionId): string;
        enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
        finalizeACPState(sessionId: SessionId): Promise<void>;
      };

      host.beginConversationTurn(sessionId);
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'pending' },
        },
      });

      // Agents keep emitting briefly after cancel: land one update in the
      // finalization tail — after the drain flushed 'pending' (through the
      // session-data command) and the finished marker was stamped (the first
      // whole-history write), but before the turn state is cleared. Wiping the
      // buffer at turn clear used to drop it.
      const originalUpdateHistory = doc.sessionData.commands.applyHistoryAction.bind(
        doc.sessionData.commands
      );
      let finalizedWrites = 0;
      doc.sessionData.commands.applyHistoryAction = (async (
        mutator: Parameters<typeof originalUpdateHistory>[0]
      ) => {
        const result = await originalUpdateHistory(mutator);
        finalizedWrites += 1;
        if (finalizedWrites === 1) {
          host.enqueueACPUpdate(sessionId, {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: ' tail' },
            },
          });
        }
        return result;
      }) as typeof doc.sessionData.commands.applyHistoryAction;

      await host.finalizeACPState(sessionId);

      await vi.advanceTimersByTimeAsync(250);

      const history = await doc.sessionData.history.readAll();
      expect(readItems(history[0])).toEqual([{ type: 'text', text: 'pending tail' }]);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('keeps batched ACP buffers isolated per session when updates interleave', async () => {
    const sessionIds = ['s-1' as SessionId, 's-2' as SessionId] as const;
    const { repo, docs, workspaceDocument, handler } = await createHandlerHarness([...sessionIds]);

    try {
      const host = handler as unknown as {
        beginConversationTurn(sessionId: SessionId): string;
        enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
      };

      for (const sessionId of sessionIds) {
        host.beginConversationTurn(sessionId);
      }

      host.enqueueACPUpdate(sessionIds[0], {
        sessionId: sessionIds[0],
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'alpha' },
        },
      });
      host.enqueueACPUpdate(sessionIds[1], {
        sessionId: sessionIds[1],
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'beta' },
        },
      });
      host.enqueueACPUpdate(sessionIds[0], {
        sessionId: sessionIds[0],
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ' one' },
        },
      });
      host.enqueueACPUpdate(sessionIds[1], {
        sessionId: sessionIds[1],
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ' two' },
        },
      });

      await vi.advanceTimersByTimeAsync(35);

      expect(workspaceDocument.getOrCreateSessionDoc).toHaveBeenCalledTimes(2);

      const firstDoc = docs.get(sessionIds[0]);
      const secondDoc = docs.get(sessionIds[1]);
      if (!firstDoc || !secondDoc) {
        throw new Error('Missing session docs for multi-session batching test');
      }

      const firstHistory = await firstDoc.sessionData.history.readAll();
      const secondHistory = await secondDoc.sessionData.history.readAll();

      expect(readItems(firstHistory[0])).toEqual([{ type: 'text', text: 'alpha one' }]);
      expect(readItems(secondHistory[0])).toEqual([{ type: 'text', text: 'beta two' }]);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('uploads ACP image content and appends an assistant image group', async () => {
    const sessionId = 's-1' as SessionId;
    const imageBytes = Buffer.from('fake-png-bytes');
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        image: {
          type: 'image',
          imageId: 'img-1',
          mimeType: 'image/png',
          fileName: 'diagram.png',
          sizeBytes: imageBytes.byteLength,
          width: 1,
          height: 1,
        },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const { repo, docs, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) {
      throw new Error(`Missing session doc for ${sessionId}`);
    }

    try {
      const host = handler as unknown as {
        beginConversationTurn(sessionId: SessionId): string;
        enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
        flushACPUpdatesNow(sessionId: SessionId): Promise<void>;
      };

      host.beginConversationTurn(sessionId);
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'image',
            data: imageBytes.toString('base64'),
            mimeType: 'image/png',
            uri: 'file:///tmp/diagram.png',
          },
        },
      });

      await host.flushACPUpdatesNow(sessionId);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const history = await doc.sessionData.history.readAll();
      const items = readItems(history[0]);
      expect(items).toEqual([
        {
          type: 'image_group',
          images: [
            {
              imageId: 'img-1',
              mimeType: 'image/png',
              fileName: 'diagram.png',
              sizeBytes: imageBytes.byteLength,
              width: 1,
              height: 1,
            },
          ],
        },
      ]);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('bounds automatic retries after a persistent ACP history failure', async () => {
    const sessionId = 's-1' as SessionId;
    const { repo, workspaceDocument, handler } = await createHandlerHarness([sessionId]);
    workspaceDocument.getOrCreateSessionDoc.mockRejectedValue(new Error('persistent failure'));

    try {
      const host = handler as unknown as {
        beginConversationTurn(sessionId: SessionId): string;
        enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
      };
      host.beginConversationTurn(sessionId);
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'retained' },
        },
      });

      await vi.advanceTimersByTimeAsync(5_000);
      expect(workspaceDocument.getOrCreateSessionDoc).toHaveBeenCalledTimes(5);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(workspaceDocument.getOrCreateSessionDoc).toHaveBeenCalledTimes(5);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('retries only unwritten ACP output in order across turns, reusing the uploaded file', async () => {
    vi.useRealTimers();
    const sessionId = 's-1' as SessionId;
    const text = 'hello from retried resource';
    const sha256 = crypto.createHash('sha256').update(text).digest('hex');
    const { repo, docs, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) {
      throw new Error(`Missing session doc for ${sessionId}`);
    }
    const uploadFileMock = vi
      .spyOn(
        handler as unknown as { uploadValidatedSessionFile: UploadValidatedSessionFileForTest },
        'uploadValidatedSessionFile'
      )
      .mockResolvedValue({
        type: 'file',
        fileId: 'file-retried',
        fileName: 'retry.txt',
        mimeType: 'text/plain',
        sizeBytes: Buffer.byteLength(text),
        sha256,
        textPreview: true,
        transport: 'r2',
        uploadedAt: 123,
        downloadUrl: 'https://server.example.test/api/files/file-retried',
      });
    const backend = await createSessionBackend(doc);
    const apply = backend.applyAgentBatch.bind(backend);
    const enqueueText = (text: string) =>
      handler['enqueueACPUpdate'](sessionId, {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      });
    let interrupted = false;
    vi.spyOn(backend, 'applyAgentBatch').mockImplementation(async (input) => {
      if (!interrupted && input.contents?.some((item) => item.type === 'file')) {
        interrupted = true;
        enqueueText(' during flush');
        throw new Error('transient history write failure');
      }
      await apply(input);
    });

    try {
      const first = handler['beginConversationTurn'](sessionId);
      enqueueText('complete');
      const middle = handler['beginConversationTurn'](sessionId);
      enqueueText('before ');
      handler['enqueueACPUpdate'](sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'resource',
            resource: { uri: 'file:///tmp/retry.txt', text, mimeType: 'text/plain' },
          },
        },
      });
      enqueueText('after');
      const last = handler['beginConversationTurn'](sessionId);
      enqueueText('queued');

      await handler['flushACPUpdatesNow'](sessionId);

      expect(uploadFileMock).toHaveBeenCalledTimes(1);
      expect(await backend.readHistory()).toMatchObject([
        { id: first, items: [{ type: 'text', text: 'complete' }] },
        {
          id: middle,
          items: [
            { type: 'text', text: 'before ' },
            { type: 'file', fileId: 'file-retried', fileName: 'retry.txt' },
            { type: 'text', text: 'after' },
          ],
        },
        { id: last, items: [{ type: 'text', text: 'queued during flush' }] },
      ]);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  }, 120_000);

  it('deduplicates the persisted prefix when a backend batch fails partway through', async () => {
    vi.useRealTimers();
    const sessionId = 'partial-acp-batch' as SessionId;
    const { repo, docs, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) throw new Error(`Missing session doc for ${sessionId}`);

    const originalAgentWrites = doc.agentWrites;
    const appliedOperationIds = new Set<string>();
    const observedOperationBatches: string[][] = [];
    let injectFailure = true;
    const retryableAgentWrites = {
      ...originalAgentWrites,
      applyAgentBatch: async (input: Parameters<typeof originalAgentWrites.applyAgentBatch>[0]) => {
        const notifications = input.notifications ?? [];
        const operationIds = input.operationIds ?? [];
        observedOperationBatches.push([...operationIds]);
        const { operationIds: _operationIds, ...batchInput } = input;

        for (const [index, notification] of notifications.entries()) {
          const operationId = operationIds[index];
          if (operationId && appliedOperationIds.has(operationId)) continue;

          await originalAgentWrites.applyAgentBatch({
            ...batchInput,
            notifications: [notification],
          });
          if (operationId) appliedOperationIds.add(operationId);
          if (injectFailure) {
            injectFailure = false;
            throw new Error('simulated backend interruption after first item');
          }
        }
      },
    };
    const originalAgentWritesDescriptor = Object.getOwnPropertyDescriptor(doc, 'agentWrites');
    Object.defineProperty(doc, 'agentWrites', {
      configurable: true,
      get: () => retryableAgentWrites,
    });

    try {
      const host = handler as unknown as {
        beginConversationTurn(id: SessionId): string;
        enqueueACPUpdate(id: SessionId, update: AcpSessionNotification): void;
        flushACPUpdatesNow(id: SessionId): Promise<void>;
      };
      host.beginConversationTurn(sessionId);
      for (const text of ['prefix', 'suffix']) {
        host.enqueueACPUpdate(sessionId, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
          },
        });
      }

      await host.flushACPUpdatesNow(sessionId);

      const history = await doc.sessionData.history.readAll();
      expect(readItems(history[0])).toEqual([{ type: 'text', text: 'prefixsuffix' }]);
      expect(observedOperationBatches).toHaveLength(2);
      expect(observedOperationBatches[1]).toEqual(observedOperationBatches[0]);
      expect(new Set(observedOperationBatches[0]).size).toBe(2);
    } finally {
      if (originalAgentWritesDescriptor) {
        Object.defineProperty(doc, 'agentWrites', originalAgentWritesDescriptor);
      } else {
        Reflect.deleteProperty(doc, 'agentWrites');
      }
      await destroyRepoOnRealTimers(repo);
    }
  });

  it('defers unread publication and coalesces plans when a plan write is retried', async () => {
    vi.useRealTimers();
    const sessionId = 's-1' as SessionId;
    const { repo, docs, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) {
      throw new Error(`Missing session doc for ${sessionId}`);
    }
    const originalSetPlan = doc.setPlan.bind(doc);
    const planSnapshots: Parameters<typeof originalSetPlan>[0][] = [];
    doc.setPlan = (async (entries: Parameters<typeof originalSetPlan>[0]) => {
      planSnapshots.push(entries);
      if (planSnapshots.length === 1) {
        throw new Error('transient plan write failure');
      }
      return await originalSetPlan(entries);
    }) as typeof doc.setPlan;

    try {
      const host = handler as unknown as {
        beginConversationTurn(sessionId: SessionId): string;
        enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
        flushACPUpdatesNow(sessionId: SessionId): Promise<void>;
      };
      host.beginConversationTurn(sessionId);
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'before' },
        },
      });
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'plan',
          entries: [{ content: 'Old', priority: 'low', status: 'pending' }],
        },
      });
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'plan',
          entries: [{ content: 'Latest', priority: 'high', status: 'in_progress' }],
        },
      });

      await host.flushACPUpdatesNow(sessionId);

      expect(planSnapshots).toHaveLength(2);
      expect(planSnapshots[0]).toEqual([
        { content: 'Latest', priority: 'high', status: 'in_progress' },
      ]);
      expect(planSnapshots[1]).toEqual(planSnapshots[0]);
      expect(readItems((await doc.sessionData.history.readAll())[0])).toEqual([
        { type: 'text', text: 'before' },
      ]);
      expect((await doc.getMetaState())?.lastMessageAt).toBeUndefined();
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  }, 120_000);

  it('persists late diff evidence against its finalized enqueue-time turn', async () => {
    vi.useRealTimers();
    const sessionId = 's-1' as SessionId;
    const { repo, handler } = await createHandlerHarness([sessionId]);
    const standardDiffSpy = vi
      .spyOn(
        handler as unknown as {
          collectCodeCollabStandardDiffs: (
            sessionId: SessionId,
            turnId: string,
            diffs: readonly unknown[]
          ) => Promise<void>;
        },
        'collectCodeCollabStandardDiffs'
      )
      .mockResolvedValue();

    try {
      const host = handler as unknown as {
        beginConversationTurn(sessionId: SessionId): string;
        enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
        flushACPUpdatesNow(sessionId: SessionId): Promise<void>;
        finalizeACPState(sessionId: SessionId, turnId?: string): Promise<void>;
      };
      const oldTurnId = host.beginConversationTurn(sessionId);
      await host.finalizeACPState(sessionId, oldTurnId);
      const persistDiffsSpy = vi
        .spyOn(
          handler as unknown as {
            persistCodeCollabTurnDiffs: (sessionId: SessionId, turnId: string) => Promise<boolean>;
          },
          'persistCodeCollabTurnDiffs'
        )
        .mockResolvedValue(true);
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'edit-1',
          status: 'completed',
          content: [{ type: 'diff', path: '/tmp/a.txt', oldText: 'old', newText: 'new' }],
        },
      });
      const newTurnId = host.beginConversationTurn(sessionId);
      expect(newTurnId).not.toBe(oldTurnId);

      await host.flushACPUpdatesNow(sessionId);

      expect(standardDiffSpy).toHaveBeenCalledWith(sessionId, oldTurnId, [
        { path: '/tmp/a.txt', oldText: 'old', newText: 'new' },
      ]);
      expect(persistDiffsSpy).toHaveBeenCalledWith(sessionId, oldTurnId);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  }, 120_000);

  it('buffers write_text_file evidence before workspace resolution', async () => {
    vi.useRealTimers();
    const sessionId = 's-1' as SessionId;
    const { repo, handler, sessionManagerMock } = await createHandlerHarness([sessionId]);
    const internals = handler as unknown as {
      beginConversationTurn(sessionId: SessionId): string;
      flushCodeCollabEvidenceWrites(sessionId: SessionId): Promise<void>;
      codeCollabV2TurnDiffs: Map<string, unknown[]>;
      resolveCodeCollabV2Workspace(sessionId: SessionId): Promise<unknown>;
    };
    const onWriteTextFile = sessionManagerMock.on.mock.calls.find(
      ([eventName]) => eventName === 'onWriteTextFile'
    )?.[1] as
      | ((
          sessionId: SessionId,
          evidence: { path: string; oldText: string | null; newText: string }
        ) => void)
      | undefined;

    try {
      expect(onWriteTextFile).toBeTypeOf('function');
      const turnId = internals.beginConversationTurn(sessionId);
      const resolveWorkspaceSpy = vi.spyOn(internals, 'resolveCodeCollabV2Workspace');

      onWriteTextFile?.(sessionId, {
        path: '/tmp/a.txt',
        oldText: 'old',
        newText: 'new',
      });
      await internals.flushCodeCollabEvidenceWrites(sessionId);

      expect(resolveWorkspaceSpy).not.toHaveBeenCalled();
      expect(internals.codeCollabV2TurnDiffs.get(`${sessionId}\0${turnId}`)).toEqual([
        {
          path: '/tmp/a.txt',
          oldText: 'old',
          newText: 'new',
          oldTextEvidence: 'strong',
        },
      ]);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  }, 120_000);

  it('restores both diff evidence sets after a transient persistence failure', async () => {
    vi.useRealTimers();
    const sessionId = 's-1' as SessionId;
    const turnId = 'turn-retry';
    const key = `${sessionId}\0${turnId}`;
    const { repo, handler } = await createHandlerHarness([sessionId]);
    const acpEvent = { path: 'a.txt', oldText: 'old', newText: 'new' };
    const editEvidence = {
      path: '/tmp/a.txt',
      changeType: 'update',
      contentDiff: { oldText: 'old', newText: 'new' },
    };
    const internals = handler as unknown as {
      codeCollabV2TurnDiffs: Map<string, unknown[]>;
      codeCollabV2TurnEdits: Map<string, unknown[]>;
      resolveCodeCollabV2Workspace: (sessionId: SessionId) => Promise<unknown>;
      persistCodeCollabTurnDiffsOnce: (sessionId: SessionId, turnId: string) => Promise<boolean>;
    };
    internals.codeCollabV2TurnDiffs.set(key, [acpEvent]);
    internals.codeCollabV2TurnEdits.set(key, [editEvidence]);
    const resolveWorkspaceSpy = vi
      .spyOn(internals, 'resolveCodeCollabV2Workspace')
      .mockResolvedValueOnce({
        ok: false,
        code: 'transient_io',
        message: 'transient workspace failure',
      })
      .mockResolvedValueOnce({ ok: false, code: 'workspace_unavailable' });

    try {
      await expect(internals.persistCodeCollabTurnDiffsOnce(sessionId, turnId)).rejects.toThrow(
        'transient workspace failure'
      );
      expect(internals.codeCollabV2TurnDiffs.get(key)).toEqual([acpEvent]);
      expect(internals.codeCollabV2TurnEdits.get(key)).toEqual([editEvidence]);

      // A later finalized-turn notification invokes the same drain again. The
      // second workspace resolution proves the restored evidence was retained
      // past the early empty-evidence return.
      await expect(internals.persistCodeCollabTurnDiffsOnce(sessionId, turnId)).resolves.toBe(
        false
      );
      expect(resolveWorkspaceSpy).toHaveBeenCalledTimes(2);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  }, 120_000);

  it('retries late finalized-turn evidence without another ACP notification', async () => {
    vi.useRealTimers();
    const sessionId = 's-1' as SessionId;
    const { repo, handler } = await createHandlerHarness([sessionId]);
    const host = handler as unknown as {
      beginConversationTurn(sessionId: SessionId): string;
      enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
      flushACPUpdatesNow(sessionId: SessionId): Promise<void>;
      finalizeACPState(sessionId: SessionId, turnId?: string): Promise<void>;
      persistCodeCollabTurnDiffs: (sessionId: SessionId, turnId: string) => Promise<boolean>;
      collectCodeCollabStandardDiffs(
        sessionId: SessionId,
        turnId: string,
        diffs: readonly unknown[]
      ): Promise<void>;
    };

    try {
      const turnId = host.beginConversationTurn(sessionId);
      await host.finalizeACPState(sessionId, turnId);
      vi.spyOn(host, 'collectCodeCollabStandardDiffs').mockResolvedValue();
      const persistSpy = vi
        .spyOn(host, 'persistCodeCollabTurnDiffs')
        .mockRejectedValueOnce(new Error('transient persistence failure'))
        .mockResolvedValueOnce(true);
      vi.useFakeTimers();

      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'edit-1',
          status: 'completed',
          content: [{ type: 'diff', path: '/tmp/a.txt', oldText: 'old', newText: 'new' }],
        },
      });
      await host.flushACPUpdatesNow(sessionId);
      expect(persistSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(99);
      expect(persistSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(persistSpy).toHaveBeenCalledTimes(2);
      expect(persistSpy).toHaveBeenLastCalledWith(sessionId, turnId);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  }, 120_000);

  it('drains pending evidence retries before cleanup closes the diff store', async () => {
    const sessionId = 's-1' as SessionId;
    const turnId = 'turn-cleanup';
    const key = `${sessionId}\0${turnId}`;
    const { repo, handler } = await createHandlerHarness([sessionId]);
    const internals = handler as unknown as {
      codeCollabV2TurnDiffs: Map<string, unknown[]>;
      codeCollabV2DiffStore: { close(): void };
      resolveCodeCollabV2Workspace: (sessionId: SessionId) => Promise<unknown>;
      persistLateCodeCollabTurnDiffs: (sessionId: SessionId, turnId: string) => Promise<void>;
    };
    internals.codeCollabV2TurnDiffs.set(key, [{ path: 'a.txt', oldText: 'old', newText: 'new' }]);
    const resolveWorkspaceSpy = vi
      .spyOn(internals, 'resolveCodeCollabV2Workspace')
      .mockRejectedValueOnce(new Error('transient persistence failure'))
      .mockResolvedValueOnce({ ok: false, code: 'workspace_unavailable' });
    const closeSpy = vi.spyOn(internals.codeCollabV2DiffStore, 'close');

    try {
      await internals.persistLateCodeCollabTurnDiffs(sessionId, turnId);
      expect(resolveWorkspaceSpy).toHaveBeenCalledTimes(1);

      await handler.cleanup();

      expect(resolveWorkspaceSpy).toHaveBeenCalledTimes(2);
      expect(internals.codeCollabV2TurnDiffs.has(key)).toBe(false);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(resolveWorkspaceSpy.mock.invocationCallOrder[1]).toBeLessThan(
        closeSpy.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER
      );

      await vi.advanceTimersByTimeAsync(2_000);
      expect(resolveWorkspaceSpy).toHaveBeenCalledTimes(2);
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  }, 120_000);

  it('stops ACP producers before the final cleanup evidence drain', async () => {
    vi.useRealTimers();
    const sessionId = 's-1' as SessionId;
    const { repo, handler, sessionManagerMock } = await createHandlerHarness([sessionId]);
    const host = handler as unknown as {
      beginConversationTurn(sessionId: SessionId): string;
      enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
      finalizeACPState(sessionId: SessionId, turnId?: string): Promise<void>;
      codeCollabV2DiffStore: { close(): void };
      resolveCodeCollabV2Workspace: (sessionId: SessionId) => Promise<unknown>;
    };

    try {
      const turnId = host.beginConversationTurn(sessionId);
      await host.finalizeACPState(sessionId, turnId);
      const resolveWorkspaceSpy = vi
        .spyOn(host, 'resolveCodeCollabV2Workspace')
        .mockResolvedValueOnce({
          ok: true,
          ownerSessionId: sessionId,
          workspaceRoot: '/tmp',
          allChanges: { scope: 'branch', baseBranch: 'main' },
        })
        .mockRejectedValueOnce(new Error('transient persistence failure'))
        .mockResolvedValueOnce({ ok: false, code: 'workspace_unavailable' });
      const closeSpy = vi.spyOn(host.codeCollabV2DiffStore, 'close');
      let cleanupCalls = 0;
      sessionManagerMock.cleanUp.mockImplementation(async () => {
        cleanupCalls += 1;
        if (cleanupCalls === 1) {
          host.enqueueACPUpdate(sessionId, {
            sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'late-cleanup-edit',
              status: 'completed',
              content: [{ type: 'diff', path: '/tmp/a.txt', oldText: 'old', newText: 'new' }],
            },
          });
        }
      });

      await handler.cleanup();

      expect(sessionManagerMock.cleanUp).toHaveBeenNthCalledWith(1, {
        keepWorkspaceDocumentOpen: true,
      });
      expect(sessionManagerMock.cleanUp).toHaveBeenNthCalledWith(2);
      expect(resolveWorkspaceSpy).toHaveBeenCalledTimes(3);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(resolveWorkspaceSpy.mock.invocationCallOrder[2]).toBeLessThan(
        closeSpy.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER
      );
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  }, 120_000);

  it('waits for pending evidence collectors before the cleanup map snapshot', async () => {
    const sessionId = 's-1' as SessionId;
    const turnId = 'turn-pending-collector';
    const key = `${sessionId}\0${turnId}`;
    const { repo, handler } = await createHandlerHarness([sessionId]);
    const internals = handler as unknown as {
      codeCollabV2PendingEvidenceWrites: Map<SessionId, Set<Promise<void>>>;
      codeCollabV2TurnDiffs: Map<string, unknown[]>;
      codeCollabV2DiffStore: { close(): void };
      resolveCodeCollabV2Workspace: (sessionId: SessionId) => Promise<unknown>;
    };
    let releaseCollector: (() => void) | undefined;
    let trackedCollector: Promise<void>;
    const pending = new Set<Promise<void>>();
    const collector = new Promise<void>((resolve) => {
      releaseCollector = () => {
        internals.codeCollabV2TurnDiffs.set(key, [
          { path: 'a.txt', oldText: 'old', newText: 'new' },
        ]);
        resolve();
      };
    });
    trackedCollector = collector.finally(() => {
      pending.delete(trackedCollector);
      if (pending.size === 0) {
        internals.codeCollabV2PendingEvidenceWrites.delete(sessionId);
      }
    });
    pending.add(trackedCollector);
    internals.codeCollabV2PendingEvidenceWrites.set(sessionId, pending);
    const resolveWorkspaceSpy = vi
      .spyOn(internals, 'resolveCodeCollabV2Workspace')
      .mockResolvedValue({ ok: false, code: 'workspace_unavailable' });
    const closeSpy = vi.spyOn(internals.codeCollabV2DiffStore, 'close');

    try {
      const cleanup = handler.cleanup();
      await Promise.resolve();
      await Promise.resolve();
      expect(closeSpy).not.toHaveBeenCalled();

      releaseCollector?.();
      await cleanup;

      expect(resolveWorkspaceSpy).toHaveBeenCalledTimes(1);
      expect(internals.codeCollabV2TurnDiffs.has(key)).toBe(false);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(resolveWorkspaceSpy.mock.invocationCallOrder[0]).toBeLessThan(
        closeSpy.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER
      );
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  }, 120_000);

  // Unlike the batch-window tests, this one never advances fake timers — it calls
  // flushACPUpdatesNow() directly. Its flush does real filesystem I/O
  // (materializeACPAgentRichContent → fs.mkdtemp/writeFile) plus native loro doc
  // writes. Holding vitest's fake clock over that real async only adds risk, and on a
  // contended CI runner the I/O can be starved past the default 30s budget. So run it
  // on real timers with extra headroom.
  it('uploads ACP embedded resources and preserves surrounding text order', async () => {
    vi.useRealTimers();
    const sessionId = 's-1' as SessionId;
    const text = 'hello from agent resource';
    const sha256 = crypto.createHash('sha256').update(text).digest('hex');
    const { repo, docs, handler } = await createHandlerHarness([sessionId]);
    const doc = docs.get(sessionId);
    if (!doc) {
      throw new Error(`Missing session doc for ${sessionId}`);
    }
    const uploadFileMock = vi
      .spyOn(
        handler as unknown as { uploadValidatedSessionFile: UploadValidatedSessionFileForTest },
        'uploadValidatedSessionFile'
      )
      .mockResolvedValue({
        type: 'file',
        fileId: 'file-1',
        fileName: 'report.txt',
        mimeType: 'text/plain',
        sizeBytes: Buffer.byteLength(text),
        sha256,
        textPreview: true,
        transport: 'r2',
        uploadedAt: 123,
        downloadUrl: 'https://server.example.test/api/files/file-1',
      });

    try {
      const host = handler as unknown as {
        beginConversationTurn(sessionId: SessionId): string;
        enqueueACPUpdate(sessionId: SessionId, update: AcpSessionNotification): void;
        flushACPUpdatesNow(sessionId: SessionId): Promise<void>;
      };

      host.beginConversationTurn(sessionId);
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'before ' },
        },
      });
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'resource',
            resource: {
              uri: 'file:///tmp/report.txt',
              text,
              mimeType: 'text/plain',
            },
          },
        },
      });
      host.enqueueACPUpdate(sessionId, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'after' },
        },
      });

      await host.flushACPUpdatesNow(sessionId);

      expect(uploadFileMock).toHaveBeenCalledTimes(1);
      expect(uploadFileMock.mock.calls[0]?.[0].file).toMatchObject({
        fileName: 'report.txt',
        mimeType: 'text/plain',
        sizeBytes: Buffer.byteLength(text),
        sha256,
        textPreview: true,
      });
      const history = await doc.sessionData.history.readAll();
      const items = readItems(history[0]);
      expect(items.map((item) => item.type)).toEqual(['text', 'file', 'text']);
      expect(items[0]).toEqual({ type: 'text', text: 'before ' });
      expect(items[1]).toEqual({
        type: 'file',
        fileId: 'file-1',
        fileName: 'report.txt',
        mimeType: 'text/plain',
        sizeBytes: Buffer.byteLength(text),
        sha256,
        textPreview: true,
        transport: 'r2',
        uploadedAt: 123,
      });
      expect(items[2]).toEqual({ type: 'text', text: 'after' });
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  }, 120_000);

  it('settles non-sessionActivity live agents via lateActivity and notifies idle on native work clear', async () => {
    const sessionId = 'session-native-settle' as SessionId;
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let liveProcess = true;
    let reportsActivity = false;
    let nativeWork: 'running' | 'background' | null = null;
    const sessionStub = {
      hasLiveAgentProcess: () => liveProcess,
      agentClient: {
        reportsSessionActivity: () => reportsActivity,
        getNativeWork: () => nativeWork,
      },
    };
    const { handler, repo, workspaceDocument } = await createHandlerHarness(
      [sessionId],
      () =>
        ({
          on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
            const list = listeners.get(event) ?? [];
            list.push(listener);
            listeners.set(event, list);
          }),
          setRequestPermissionHandler: vi.fn(),
          getSession: vi.fn((id: SessionId) => (id === sessionId ? sessionStub : null)),
          getPendingSession: vi.fn(() => undefined),
          cleanUp: vi.fn(async () => {}),
        }) as unknown as SessionManager
    );
    const sessionMeta = {
      id: sessionId,
      machineId: 'm-1',
      userId: 'u-1',
      cliType: 'builtin',
      agentType: 'antigravity',
      isArchived: false,
    };
    (workspaceDocument as Record<string, unknown>).peekSessionDoc = vi.fn(() => undefined);
    (workspaceDocument.repo as Record<string, unknown>).listDoc = vi.fn(async () => [
      { docId: getSessionRoomId(sessionId), meta: sessionMeta },
    ]);
    workspaceDocument.repo.getDocMeta.mockImplementation(async (roomId?: string) =>
      roomId === getSessionRoomId(sessionId) ? { meta: sessionMeta } : undefined
    );

    try {
      (
        handler as unknown as {
          executionService: { setOperationInbox(inbox: unknown): void };
        }
      ).executionService.setOperationInbox({});
      const authority = handler.getAutomationSessionAuthority();
      const woken: SessionId[] = [];
      authority.setObservations({
        stage: () => {},
        turn: async () => {},
        capacity: async () => {},
        idle: (id) => woken.push(id),
      });

      expect(await authority.settled(sessionId, 'u-1')).toEqual({
        value: 'yes',
        reason: 'group_settled',
      });

      const presence = (
        handler as unknown as {
          sessionActivePresence: SessionActivePresenceControllerLegacy;
        }
      ).sessionActivePresence;
      presence.native.noteLateActivity(sessionId);
      expect(await authority.settled(sessionId, 'u-1')).toEqual({
        value: 'no',
        reason: 'native_work_active',
      });
      presence.native.clearLateActivity(sessionId);
      expect(await authority.settled(sessionId, 'u-1')).toEqual({
        value: 'yes',
        reason: 'group_settled',
      });

      reportsActivity = true;
      nativeWork = 'running';
      for (const listener of listeners.get('onNativeWorkChanged') ?? []) {
        listener(sessionId, 'running');
      }
      expect(woken).toEqual([]);
      expect(await authority.settled(sessionId, 'u-1')).toEqual({
        value: 'no',
        reason: 'native_work_active',
      });

      nativeWork = 'background';
      for (const listener of listeners.get('onNativeWorkChanged') ?? []) {
        listener(sessionId, 'background');
      }
      expect(woken).toEqual([sessionId]);
      expect(await authority.settled(sessionId, 'u-1')).toEqual({
        value: 'yes',
        reason: 'group_settled',
      });

      nativeWork = null;
      for (const listener of listeners.get('onNativeWorkChanged') ?? []) {
        listener(sessionId, null);
      }
      expect(await authority.settled(sessionId, 'u-1')).toEqual({
        value: 'yes',
        reason: 'group_settled',
      });

      nativeWork = 'running';
      liveProcess = false;
      expect(await authority.settled(sessionId, 'u-1')).toEqual({
        value: 'yes',
        reason: 'group_settled',
      });
    } finally {
      await destroyRepoOnRealTimers(repo);
    }
  });
});
