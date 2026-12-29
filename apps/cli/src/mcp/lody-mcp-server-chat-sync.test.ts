import { createHistoryWriter } from '@lody/shared/history-writer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LoroDoc } from 'loro-crdt';
import { createLoroSessionData } from '@lody/shared/session-data';
import {
  getSessionRoomId,
  LODY_CHAIN_DEPTH_SOFT_LIMIT,
  LODY_MAX_CHAIN_DEPTH,
  type LodyOperationCompletion,
  type LodyOperationItemResult,
  type SessionId,
  type MachineId,
} from '@lody/shared';
import { LodyOperationStoreError, type LodyOperationStore } from '@/orchestration/operation-store';
import type { SessionToolHandlers } from './session-tool-router';
import { runWithDaemonWorkspace } from '@/lib/session-command-environment';

const mocks = vi.hoisted(() => ({
  accept: vi.fn(),
  operationInbox: vi.fn(),
  activeInvocation: vi.fn(),
  createSessionResult: vi.fn(),
  sendSessionChatResult: vi.fn(),
  finish: vi.fn(),
  get: vi.fn(),
  findMatchingRetry: vi.fn(),
  getDocMeta: vi.fn(),
  snapshot: vi.fn(),
  markItemInputDurable: vi.fn(),
  validateSessionChatTarget: vi.fn(),
  validateSessionCreateOptions: vi.fn(),
  readTurn: vi.fn(),
  sessionDoc: vi.fn(),
}));

vi.mock('@/lib/command-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/command-runtime')>();
  return {
    ...actual,
    getAuthContextOrThrow: vi.fn(() => ({ token: 'token', userId: 'requester-user-id' })),
    resolveWorkspaceOrThrow: vi.fn(async () => ({ id: 'workspace-id' })),
    syncWorkspaceMetaForRead: vi.fn(async () => undefined),
    withWorkspaceManager: vi.fn(
      async (
        _auth: unknown,
        _workspace: unknown,
        _source: unknown,
        fn: (manager: unknown) => Promise<unknown>
      ) =>
        await fn({
          repo: { getDocMeta: mocks.getDocMeta },
          getMachinePresenceView: vi.fn(async () => ({
            online: new Set(['machine-id']),
            synced: true,
          })),
          syncDocOrThrow: async () => undefined,
          getOrCreateSessionDoc: vi.fn(
            async (sessionId?: SessionId) =>
              mocks.sessionDoc(sessionId) ?? { getMetaState: async () => ({}) }
          ),
        })
    ),
  };
});

vi.mock('@/commands/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/commands/session')>();
  return {
    ...actual,
    createSessionResult: mocks.createSessionResult,
    sendSessionChatResult: mocks.sendSessionChatResult,
    validateSessionChatTarget: mocks.validateSessionChatTarget,
    validateSessionCreateOptions: mocks.validateSessionCreateOptions,
  };
});

vi.mock('@/orchestration/operation-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/orchestration/operation-store')>();
  return {
    ...actual,
    LodyOperationStore: class {
      get inbox() {
        return (
          mocks.operationInbox() ?? {
            unreadCompleted: () => ({ members: [], total: 0 }),
            acknowledgeOperation: () => false,
            acknowledgeReadAssistantTurns: () => [],
          }
        );
      }
      findMatchingRetry = mocks.findMatchingRetry;
      accept = mocks.accept;
      finish = mocks.finish;
      get = mocks.get;
      snapshot = mocks.snapshot;
      markItemInputDurable = mocks.markItemInputDurable;
    },
    runWithOperationStoreBusyRetry: vi.fn(async (fn: () => unknown) => await fn()),
  };
});

vi.mock('@/session/session-backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/session/session-backend')>();
  return {
    ...actual,
    createSessionBackend: vi.fn(async (doc, meta) =>
      doc?.sessionData
        ? actual.createSessionBackend(doc, meta)
        : {
            history: { readTurn: mocks.readTurn, readMetadata: async () => [] },
            readHistory: async () => [],
          }
    ),
  };
});

vi.mock('@lody/shared/node/local-ipc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lody/shared/node/local-ipc')>();
  const { Effect } = await import('effect');
  return {
    ...actual,
    makeLocalControlClientAuto: vi.fn(() => ({
      machineRpc: vi.fn(() =>
        Effect.sync(() => ({
          ok: true as const,
          result: mocks.activeInvocation(),
        }))
      ),
    })),
  };
});

import {
  WORKSPACE_SYNC_UNAVAILABLE_MESSAGE,
  WorkspaceSyncUnavailableError,
} from '@/lib/command-runtime';

import {
  MachineFlockReadUnavailableError,
  MachineOfflineError,
  resolveEffectiveSessionCreateDispatchConfig,
} from '@/commands/session';
import { LoroRepo, RepoTransportError } from 'loro-repo';
import { StreamsTransportAdapter } from 'loro-repo/transport/streams';
import { LoroDocumentManager } from '@/lib/loro/doc';
import { getLogger } from '@/utils/logger';
import type { AgentConfigMeta, WorkspaceId } from '@lody/shared';
import { MachineAccessVerificationError } from '@/session/session-access-retry';
import { FlockSyncTimeoutError } from '@/lib/loro/timeout-utils';

import {
  __lodyMcpServerInternals,
  buildSessionToolServer,
  runWithMcpSessionContext,
} from './lody-mcp-server';

const {
  mcpErrorResult,
  startSessionChatOperation,
  startSessionChatManyOperation,
  startSessionCreateOperation,
  startSessionCreateManyOperation,
} = __lodyMcpServerInternals;

const requesterSession = {
  id: 'requester-session-id',
  machineId: 'machine-id',
  userId: 'requester-user-id',
  cliType: 'codex',
  agentType: 'codex',
};

const targetSession = {
  id: 'target-session-id',
  machineId: 'machine-id',
  userId: 'target-user-id',
  cliType: 'codex',
  agentType: 'codex',
};

const expectSyncErrorResult = (
  result: ReturnType<typeof mcpErrorResult>,
  message = WORKSPACE_SYNC_UNAVAILABLE_MESSAGE,
  retryable = true
): void => {
  const content = result.content[0];
  if (!content || content.type !== 'text') throw new Error('expected text result');
  expect(JSON.parse(content.text)).toEqual({
    ok: false,
    error: {
      code: 'SYNC_UNAVAILABLE',
      message,
      retryable,
    },
  });
};

const callAndMapMcpError = async (call: () => Promise<unknown>) => {
  try {
    await call();
    throw new Error('expected prevalidation to fail');
  } catch (error) {
    return mcpErrorResult(error);
  }
};

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  vi.stubEnv('LODY_MCP_MACHINE_ID', 'machine-id');
  vi.stubEnv('LODY_MCP_WORKSPACE_ID', 'workspace-id');
  vi.stubEnv('LODY_MCP_SESSION_ID', requesterSession.id);
  mocks.activeInvocation.mockReturnValue({
    type: 'session/active-invocation-context' as const,
    sessionId: requesterSession.id,
    active: true as const,
    requesterUserId: requesterSession.userId,
    sourceTurnId: 'requester-turn-id',
    inputConfig: {},
  });
  mocks.findMatchingRetry.mockReturnValue(undefined);
  mocks.readTurn.mockImplementation(async (id: string) => ({
    state: 'ready',
    turn: {
      role: id.startsWith('assistant:') ? 'assistant' : 'user',
      author: id.startsWith('assistant:')
        ? {
            v: 1,
            kind: 'agent',
            sessionId: requesterSession.id,
            turnId: 'requester-turn-id',
            name: 'Codex',
          }
        : { v: 1, kind: 'human', userId: requesterSession.userId },
    },
  }));
  mocks.getDocMeta.mockImplementation(async (roomId: string) => {
    const session = [requesterSession, targetSession].find(
      (candidate) => getSessionRoomId(candidate.id as SessionId) === roomId
    );
    return session ? { meta: session } : undefined;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('returns an explicit Inbox error before opening storage, then accepts calls after recovery', async () => {
  let available = false;
  const handlers: SessionToolHandlers = new Map();
  const server = buildSessionToolServer(handlers);
  const handler = handlers.get('lody_operation');
  if (!handler) throw new Error('operation_get handler missing');
  const call = () =>
    runWithMcpSessionContext(
      {
        machineId: 'machine-id',
        workspaceId: 'workspace-id',
        sessionId: requesterSession.id as SessionId,
        localControlSocketPath: undefined,
        workdir: '/tmp',
        assertOperationInboxAvailable: () => {
          if (!available)
            throw new LodyOperationStoreError(
              'INBOX_UNAVAILABLE',
              'Inbox is temporarily unavailable',
              true
            );
        },
      },
      () => handler({ action: 'get', arguments: { operationId: 'startup-test' } })
    );
  try {
    const degraded = await call();
    expect(degraded.isError).toBe(true);
    expect(JSON.parse((degraded.content[0] as { text: string }).text)).toMatchObject({
      ok: false,
      error: { code: 'INBOX_UNAVAILABLE', retryable: true },
    });
    available = true;
    mocks.snapshot.mockReturnValue({ operationId: 'startup-test', state: 'active' });
    const recovered = await call();
    expect(JSON.parse((recovered.content[0] as { text: string }).text)).toMatchObject({
      operationId: 'startup-test',
      state: 'active',
    });
  } finally {
    await server.close();
  }
});

describe('session chat prevalidation sync failures', () => {
  beforeEach(() => {
    mocks.validateSessionChatTarget.mockRejectedValue(
      new WorkspaceSyncUnavailableError({
        message: 'prewrite sync failed',
        cause: new Error('transport unavailable'),
      })
    );
  });

  it('preserves retryable sync semantics through single chat before accepting an operation', async () => {
    const result = await callAndMapMcpError(() =>
      startSessionChatOperation({
        operationId: 'single-chat-operation',
        sessionId: targetSession.id,
        prompt: 'continue',
      })
    );

    expectSyncErrorResult(result);
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it('does not persist a batch operation when chat prevalidation sync is unavailable', async () => {
    const result = await callAndMapMcpError(() =>
      startSessionChatManyOperation({
        operationId: 'batch-chat-operation',
        items: [{ sessionId: targetSession.id, prompt: 'continue' }],
      })
    );

    expectSyncErrorResult(result);
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it('fails closed when the active execution runtime has already been released', async () => {
    mocks.activeInvocation.mockReturnValue({
      type: 'session/active-invocation-context' as const,
      sessionId: requesterSession.id,
      active: false as const,
    });

    const result = await callAndMapMcpError(() =>
      startSessionChatOperation({
        operationId: 'inactive-runtime-operation',
        sessionId: targetSession.id,
        prompt: 'continue',
      })
    );
    const content = result.content[0];
    if (!content || content.type !== 'text') throw new Error('expected text result');
    expect(JSON.parse(content.text)).toEqual({
      ok: false,
      error: {
        code: 'INVOKING_TURN_NOT_FOUND',
        message: 'The exact Turn driving this MCP invocation is no longer active.',
        retryable: false,
      },
    });
    expect(mocks.validateSessionChatTarget).not.toHaveBeenCalled();
    expect(mocks.accept).not.toHaveBeenCalled();
  });
});

describe('turn-scoped reverse chat rejection', () => {
  let sessionData: ReturnType<typeof createLoroSessionData>;
  let store: LodyOperationStore;
  let root: string;
  let writer: ReturnType<typeof createHistoryWriter>;
  let delivered: { sessionId: string; prompt: string }[];

  const withActiveRuntime = <T>(run: () => Promise<T>) =>
    runWithDaemonWorkspace(
      {
        workspaceId: 'workspace-id' as WorkspaceId,
        machineId: requesterSession.machineId as MachineId,
        userId: requesterSession.userId,
        manager: {} as LoroDocumentManager,
        readInvocation: mocks.activeInvocation,
      },
      run
    );

  const setInput = (turnId: string, senderSessionId?: string) => {
    writer.append({
      id: turnId,
      role: 'user',
      timestamp: '2026-10-12T00:00:00Z',
      userId: requesterSession.userId,
      author: senderSessionId
        ? {
            v: 1,
            kind: 'agent',
            sessionId: senderSessionId,
            turnId: 'sender-turn',
            name: 'Agent A',
          }
        : { v: 1, kind: 'human', userId: requesterSession.userId },
      items: [{ type: 'text', text: 'Synthetic delegated work' }],
      fileDiff: [],
    });
    writer.append({
      id: `assistant:${turnId}`,
      role: 'assistant',
      timestamp: '2026-10-12T00:00:00Z',
      author: { v: 1, kind: 'agent', sessionId: requesterSession.id, turnId, name: 'Agent B' },
      items: [],
      fileDiff: [],
    });
    mocks.activeInvocation.mockReturnValue({
      type: 'session/active-invocation-context',
      sessionId: requesterSession.id,
      active: true,
      requesterUserId: requesterSession.userId,
      sourceTurnId: turnId,
      inputConfig: {},
    });
  };

  const storedOperations = () =>
    store.listForRequester({
      workspaceId: 'workspace-id' as WorkspaceId,
      requesterSessionId: requesterSession.id as SessionId,
      requesterUserId: requesterSession.userId,
    }).items;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lody-reverse-chat-'));
    const actual = await vi.importActual<typeof import('@/orchestration/operation-store')>(
      '@/orchestration/operation-store'
    );
    store = new actual.LodyOperationStore(path.join(root, 'operations.sqlite3'));
    mocks.accept.mockImplementation(store.accept.bind(store));
    mocks.findMatchingRetry.mockImplementation(store.findMatchingRetry.bind(store));
    mocks.snapshot.mockImplementation(store.snapshot.bind(store));
    mocks.get.mockImplementation(store.get.bind(store));
    mocks.finish.mockImplementation(store.finish.bind(store));
    mocks.markItemInputDurable.mockImplementation(store.markItemInputDurable.bind(store));
    const doc = new LoroDoc();
    writer = createHistoryWriter(doc);
    const data = createLoroSessionData({
      sessionId: requesterSession.id as SessionId,
      doc,
      writer,
    });
    sessionData = data;
    mocks.readTurn.mockImplementation(data.history.readTurn.bind(data.history));
    setInput('requester-turn-id', targetSession.id);
    delivered = [];
    mocks.sendSessionChatResult.mockImplementation(
      async (
        _auth,
        _workspace,
        _manager,
        sessionId: string,
        prompt: string,
        _config,
        _output,
        _wait,
        options
      ) => {
        delivered.push({ sessionId, prompt });
        return { sessionId, userTurnId: options?.userTurnId ?? 'legacy-target-turn' };
      }
    );
  });

  afterEach(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  it.each(['session_chat', 'session_create'] as const)(
    'keeps missing-snapshot %s recovery Agent-authored and rejects chat back to its source',
    async (kind) => {
      const actualStore = await vi.importActual<typeof import('@/orchestration/operation-store')>(
        '@/orchestration/operation-store'
      );
      const commands =
        await vi.importActual<typeof import('@/commands/session')>('@/commands/session');
      store.accept({
        workspaceId: 'workspace-id' as never,
        ownerMachineId: 'machine-id' as never,
        requesterSessionId: targetSession.id as SessionId,
        requesterUserId: requesterSession.userId,
        operationId: 'incoming-without-display-snapshot',
        kind,
        canonicalCommand: { prompt: 'Recovered work' },
        frozenContinuationConfig: { sourceTurnId: 'source-a-turn', inputConfig: {} },
        initiatorChainDepth: 0,
        createdAt: '2026-10-12T00:00:00Z',
        deadlineAt: '2099-01-01T00:00:00Z',
        items: [
          {
            status: 'active',
            target: { sessionId: requesterSession.id as SessionId, userTurnId: 'recovered-input' },
            inputDurable: false,
          },
        ],
      });
      store.close();
      store = new actualStore.LodyOperationStore(path.join(root, 'operations.sqlite3'));
      mocks.accept.mockImplementation(store.accept.bind(store));
      mocks.get.mockImplementation(store.get.bind(store));
      mocks.findMatchingRetry.mockImplementation(store.findMatchingRetry.bind(store));
      mocks.snapshot.mockImplementation(store.snapshot.bind(store));
      const recovered = store.get(
        targetSession.id as SessionId,
        'incoming-without-display-snapshot'
      );
      expect(recovered.author).toEqual({
        v: 1,
        kind: 'agent',
        sessionId: targetSession.id,
        turnId: 'source-a-turn',
        name: 'Agent',
      });
      const delegatedRequester = { userId: recovered.requesterUserId, author: recovered.author };
      let input: import('@lody/shared').SessionHistoryInput;
      if (kind === 'session_create') {
        const prepared = await commands.prepareSessionInput(
          {
            userId: recovered.requesterUserId,
            machineId: 'machine-id',
            token: '',
            userName: 'User',
            userEmail: 'user@example.test',
            machineName: 'Local',
          } as never,
          { id: 'workspace-id', name: 'Workspace', slug: 'workspace', role: 'owner' },
          // An ordinary workspace: recovery keeps its existing, unencrypted path.
          { isEncryptedWorkspace: () => false, repo: { getMeta: () => undefined } } as never,
          'Recovered work',
          {
            workspaceMetaPrewriteSatisfied: true,
            bypassSessionQuota: true,
            historyBackend: 'loro',
            userTurnId: 'recovered-input',
            delegatedRequester,
          },
          { inheritSessionDefaults: false, mcpServerIds: [] },
          {
            targetMachine: { id: 'machine-id', ownerUserId: recovered.requesterUserId },
            agentConfig: {
              id: 'agent-id',
              machineId: 'machine-id',
              cliType: 'registry',
              agentType: 'fixture',
            },
          } as never
        );
        input = prepared.userTurn;
        writer.append(input as never);
      } else {
        await commands.appendUserPromptHistory({
          sessionDoc: {
            sessionData,
            sessionId: requesterSession.id,
            getMetaState: async () => ({ historyBackend: 'loro' }),
            appendUserTurn: async (entry: import('@lody/shared').SessionHistoryInput) => {
              writer.append(entry as never);
            },
          } as never,
          prompt: 'Recovered work',
          userId: delegatedRequester.userId,
          author: delegatedRequester.author,
          preallocatedId: 'recovered-input',
        });
        input = writer
          .readStored()
          .find(
            (entry) => entry.id === 'recovered-input'
          ) as import('@lody/shared').SessionHistoryInput;
      }
      expect(input.author).toEqual(recovered.author);
      expect(input.userId).toBe(recovered.requesterUserId);
      mocks.activeInvocation.mockReturnValue({
        type: 'session/active-invocation-context',
        sessionId: requesterSession.id,
        active: true,
        requesterUserId: recovered.requesterUserId,
        sourceTurnId: input.id,
        inputConfig: {},
      });
      const result = await callAndMapMcpError(() =>
        startSessionChatOperation({
          sessionId: targetSession.id,
          prompt: 'Acknowledge',
          operationId: 'forbidden-recovered-reply',
        })
      );
      const content = result.content[0];
      if (!content || content.type !== 'text') throw new Error('expected error');
      expect(JSON.parse(content.text)).toMatchObject({
        ok: false,
        error: { code: 'REVERSE_CHAT_FORBIDDEN', retryable: false },
      });
      expect(storedOperations()).toEqual([]);
      expect(delivered).toEqual([]);
    }
  );

  it('reports the remaining chain budget to an agent dispatching past the soft limit', async () => {
    mocks.activeInvocation.mockReturnValue({
      ...mocks.activeInvocation(),
      inputConfig: { chainDepth: LODY_CHAIN_DEPTH_SOFT_LIMIT },
    });
    const thirdSession = { ...targetSession, id: 'third-session-id' };
    mocks.getDocMeta.mockImplementation(async (roomId: string) => {
      const session = [requesterSession, targetSession, thirdSession].find(
        (candidate) => getSessionRoomId(candidate.id as SessionId) === roomId
      );
      return session ? { meta: session } : undefined;
    });
    const reply = await startSessionChatManyOperation({
      operationId: 'deep-batch',
      items: [{ sessionId: thirdSession.id, prompt: 'Work for C' }],
    });
    expect(reply).toMatchObject({
      chainBudget: {
        hop: LODY_CHAIN_DEPTH_SOFT_LIMIT + 1,
        max: LODY_MAX_CHAIN_DEPTH,
        remaining: LODY_MAX_CHAIN_DEPTH - LODY_CHAIN_DEPTH_SOFT_LIMIT - 1,
      },
    });
    expect(delivered).toEqual([{ sessionId: thirdSession.id, prompt: 'Work for C' }]);
  });

  it.each(['single', 'batch'] as const)(
    'rejects a %s chat from a Turn at the chain cap and tells the human once',
    async (kind) => {
      mocks.activeInvocation.mockReturnValue({
        ...mocks.activeInvocation(),
        inputConfig: { chainDepth: LODY_MAX_CHAIN_DEPTH },
      });
      mocks.sessionDoc.mockReturnValue({
        sessionId: requesterSession.id,
        sessionData,
        getMetaState: async () => ({ historyBackend: 'loro' }),
      });
      const args = { sessionId: targetSession.id, prompt: 'Go one level deeper' };
      const dispatch = () =>
        callAndMapMcpError(() =>
          kind === 'single'
            ? startSessionChatOperation({ ...args, operationId: 'capped-single' })
            : startSessionChatManyOperation({ operationId: 'capped-batch', items: [args] })
        );
      for (const result of [await dispatch(), await dispatch()]) {
        const content = result.content[0];
        if (!content || content.type !== 'text') throw new Error('expected error');
        const parsed = JSON.parse(content.text) as { error: { message: string } };
        expect(parsed).toMatchObject({
          ok: false,
          error: { code: 'CHAIN_DEPTH_EXCEEDED', retryable: false },
        });
        expect(parsed.error.message).toContain(
          `hop ${LODY_MAX_CHAIN_DEPTH} of ${LODY_MAX_CHAIN_DEPTH}`
        );
      }
      expect(storedOperations()).toEqual([]);
      expect(delivered).toEqual([]);
      const notices = writer
        .readStored()
        .filter((entry) =>
          entry.items?.some(
            (item) =>
              item.type === 'system_notice' &&
              item.name === 'agent_warning' &&
              (item.meta as { source?: string } | undefined)?.source ===
                'delegationChainDispatchRejected'
          )
        );
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ role: 'system' });
    }
  );

  it.each(['single', 'batch', 'legacy'] as const)(
    'rejects a %s chat back to the current input sender without durable work or target input',
    async (kind) => {
      const args = { sessionId: targetSession.id, prompt: 'Please acknowledge' };
      let result: ReturnType<typeof mcpErrorResult>;
      if (kind === 'legacy') {
        const handlers: SessionToolHandlers = new Map();
        const server = buildSessionToolServer(handlers);
        try {
          const handler = handlers.get('lody_session_chat');
          if (!handler) throw new Error('chat handler missing');
          result = await handler({ ...args, wait: true });
        } finally {
          await server.close();
        }
      } else {
        result = await callAndMapMcpError(() =>
          kind === 'single'
            ? startSessionChatOperation({ ...args, operationId: 'reverse-single' })
            : startSessionChatManyOperation({
                operationId: 'reverse-batch',
                defaults: args,
                items: [{}, {}],
              })
        );
      }
      const content = result.content[0];
      if (!content || content.type !== 'text') throw new Error('expected error');
      expect(JSON.parse(content.text)).toMatchObject({
        ok: false,
        error: { code: 'REVERSE_CHAT_FORBIDDEN', retryable: false },
      });
      expect(storedOperations()).toEqual([]);
      expect(delivered).toEqual([]);
    }
  );

  it.each(['history', 'runtime'] as const)(
    'rejects only the reverse item using %s provenance and persists the unrelated target once',
    async (source) => {
      if (source === 'runtime') {
        mocks.activeInvocation.mockReturnValue({
          ...mocks.activeInvocation(),
          sender: { kind: 'agent', sessionId: targetSession.id },
        });
        mocks.readTurn.mockImplementation(async (id: string) => {
          if (!id.startsWith('assistant:')) throw new Error('Input history unavailable');
          return sessionData.history.readTurn(id);
        });
      }
      const thirdSession = { ...targetSession, id: 'third-session-id' };
      mocks.getDocMeta.mockImplementation(async (roomId: string) => {
        const session = [requesterSession, targetSession, thirdSession].find(
          (candidate) => getSessionRoomId(candidate.id as SessionId) === roomId
        );
        return session ? { meta: session } : undefined;
      });
      const args = {
        operationId: 'mixed-batch',
        items: [
          { sessionId: targetSession.id, prompt: 'Reply to A' },
          { sessionId: thirdSession.id, prompt: 'Work for C' },
        ],
      };
      const dispatch = () => startSessionChatManyOperation(args);
      await (source === 'runtime' ? withActiveRuntime(dispatch) : dispatch());
      const accepted = store.get(requesterSession.id as SessionId, args.operationId);
      expect(accepted.items[0]).toMatchObject({
        status: 'failed',
        error: { code: 'REVERSE_CHAT_FORBIDDEN', retryable: false },
      });
      expect(accepted.items[1]).toMatchObject({
        status: 'active',
        inputDurable: true,
        target: { sessionId: thirdSession.id },
      });
      expect(delivered).toEqual([{ sessionId: thirdSession.id, prompt: 'Work for C' }]);
      await (source === 'runtime' ? withActiveRuntime(dispatch) : dispatch());
      expect(delivered).toEqual([{ sessionId: thirdSession.id, prompt: 'Work for C' }]);
    }
  );

  it.each(['single', 'batch'] as const)(
    'accepts a %s chat from a Goal turn without an input history row',
    async (kind) => {
      writer.append({
        id: 'assistant:goal:resume:synthetic',
        role: 'assistant',
        timestamp: '2026-10-12T00:00:00Z',
        author: {
          v: 1,
          kind: 'agent',
          sessionId: requesterSession.id,
          turnId: 'goal:resume:synthetic',
          name: 'Agent B',
        },
        items: [],
        fileDiff: [],
      });
      mocks.activeInvocation.mockReturnValue({
        ...mocks.activeInvocation(),
        sourceTurnId: 'goal:resume:synthetic',
        sender: { kind: 'user' },
      });
      const args = { sessionId: targetSession.id, prompt: 'Continue the task' };
      if (kind === 'single') {
        await withActiveRuntime(() =>
          startSessionChatOperation({ ...args, operationId: 'goal-single' })
        );
      } else {
        await withActiveRuntime(() =>
          startSessionChatManyOperation({ operationId: 'goal-batch', items: [args] })
        );
      }
      expect(storedOperations()).toHaveLength(1);
      expect(delivered).toEqual([args]);
    }
  );

  it.each(['human', 'another-agent'] as const)(
    'allows a later %s input to chat to A despite the earlier delegated turn',
    async (source) => {
      setInput('fresh-turn', source === 'another-agent' ? 'another-sender' : undefined);
      await startSessionChatOperation({
        operationId: 'human-followup',
        sessionId: targetSession.id,
        prompt: 'New user-authorized work',
      });
      expect(storedOperations().map((operation) => operation.operationId)).toEqual([
        'human-followup',
      ]);
      expect(delivered).toEqual([
        { sessionId: targetSession.id, prompt: 'New user-authorized work' },
      ]);
    }
  );

  it.each([false, true])(
    'freezes exact pending input provenance before Operation acceptance (delegated=%s)',
    async (delegated) => {
      setInput('pending-provenance', delegated ? 'sender-session' : undefined);
      mocks.activeInvocation.mockReturnValue({
        ...mocks.activeInvocation(),
        notificationOriginTurnIds: [],
        notificationProvenancePending: true,
      });
      await startSessionChatOperation({
        operationId: 'provenance-operation',
        sessionId: targetSession.id,
        prompt: 'Work',
      });
      expect(
        store.get(requesterSession.id as SessionId, 'provenance-operation').frozenContinuationConfig
          .notificationOriginTurnIds
      ).toEqual(delegated ? [] : ['pending-provenance']);
    }
  );

  it('rejects unsynchronized provenance before acceptance and accepts the same id after sync', async () => {
    const active = {
      type: 'session/active-invocation-context',
      sessionId: requesterSession.id,
      active: true,
      requesterUserId: requesterSession.userId,
      sourceTurnId: 'late-input',
      inputConfig: {},
      notificationOriginTurnIds: [],
      notificationProvenancePending: true,
    };
    mocks.activeInvocation.mockReturnValue(active);
    const args = { operationId: 'late-provenance', sessionId: targetSession.id, prompt: 'Work' };
    const result = await callAndMapMcpError(() => startSessionChatOperation(args));
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
      error: { code: 'INVOKING_INPUT_NOT_READY', retryable: true },
    });
    expect(storedOperations()).toEqual([]);
    expect(delivered).toEqual([]);
    setInput('late-input');
    mocks.activeInvocation.mockReturnValue(active);
    await startSessionChatOperation(args);
    expect(
      store.get(requesterSession.id as SessionId, args.operationId).frozenContinuationConfig
        .notificationOriginTurnIds
    ).toEqual(['late-input']);
    expect(delivered).toHaveLength(1);
  });

  it('reports a materialized create as accepted when its durable mark hits a busy store', async () => {
    setInput('create-input');
    mocks.validateSessionCreateOptions.mockResolvedValue({ mcpServerIds: [] });
    const created: string[] = [];
    mocks.createSessionResult.mockImplementation(
      async (_auth, _workspace, _manager, _prompt, options) => {
        created.push(options.sessionId);
        return { sessionId: options.sessionId, userTurnId: options.userTurnId };
      }
    );
    mocks.markItemInputDurable.mockImplementation(() => {
      throw new LodyOperationStoreError('STORE_BUSY', 'busy', true);
    });
    const args = { operationId: 'busy-mark-create', prompt: 'Review the change' };

    const result = await startSessionCreateOperation(args);

    expect(result).toMatchObject({
      id: 'busy-mark-create',
      state: 'active',
      items: [{ status: 'active', inputDurable: false, target: { sessionId: created[0] } }],
    });
    // The level-checked Coordinator, not the caller, finishes the durable mark.
    expect(store.get(requesterSession.id as SessionId, args.operationId).state).toBe('active');
    await startSessionCreateOperation({ ...args, operationId: 'busy-mark-create-fresh-id' });
    expect(created).toHaveLength(1);
  });

  it('does not fall back to earlier history when the exact active input is unavailable', async () => {
    mocks.activeInvocation.mockReturnValue({
      type: 'session/active-invocation-context',
      sessionId: requesterSession.id,
      active: true,
      requesterUserId: requesterSession.userId,
      sourceTurnId: 'missing-input',
      inputConfig: {},
    });
    const result = await callAndMapMcpError(() =>
      startSessionChatOperation({
        operationId: 'missing-source',
        sessionId: targetSession.id,
        prompt: 'Must not dispatch',
      })
    );
    const content = result.content[0];
    if (!content || content.type !== 'text') throw new Error('expected error');
    expect(JSON.parse(content.text)).toMatchObject({
      error: { code: 'INVOKING_TURN_NOT_FOUND', retryable: false },
    });
    expect(storedOperations()).toEqual([]);
    expect(delivered).toEqual([]);
  });

  it('enriches a configured assistant author with runtime modelInfo when freezing an MCP invoking author', async () => {
    const providerModelId = '550e8400-e29b-41d4-a716-446655440000/codex%2Fgpt-6.2-sol';
    setInput('source-configured-turn');
    writer.append({
      id: 'assistant:source-configured-turn',
      role: 'assistant',
      timestamp: '2026-10-12T00:00:01Z',
      author: {
        v: 1,
        kind: 'agent',
        sessionId: requesterSession.id,
        turnId: 'source-configured-turn',
        name: 'Lody Agent',
        cliType: 'builtin',
        agentType: 'sorbet',
        model: { id: providerModelId, source: 'configured' },
        reasoningEffort: 'medium',
      },
      modelInfo: { modelId: providerModelId, name: 'GPT-6.2 Sol' },
      items: [],
      fileDiff: [],
    });
    await startSessionChatOperation({
      operationId: 'enriched-author-op',
      sessionId: targetSession.id,
      prompt: 'Check author metadata',
    });
    const accepted = store.get(requesterSession.id as SessionId, 'enriched-author-op');
    expect(accepted.author).toMatchObject({
      kind: 'agent',
      sessionId: requesterSession.id,
      turnId: 'source-configured-turn',
      name: 'Lody Agent',
      reasoningEffort: 'medium',
      model: {
        id: providerModelId,
        name: 'GPT-6.2 Sol',
        source: 'runtime',
      },
    });
  });
});

describe('Machine catalog retry guidance and accepted chat recovery', () => {
  it('exposes a bounded caller budget without changing the strict error wire shape', () => {
    const error = new MachineFlockReadUnavailableError({
      message: 'private transport details',
      cause: new FlockSyncTimeoutError('private timeout details'),
      selection: { kind: 'ACP model', id: 'missing-model' },
    });
    expectSyncErrorResult(
      mcpErrorResult(error),
      'Machine catalog synchronization was not confirmed. Cannot validate ACP model "missing-model" from the local replica.' +
        ' If no active Operation handle was returned, wait at least 5 seconds between attempts, make at most 3 total attempts (the initial call plus 2 retries), and reuse the identical request and operationId when present. Then stop and report the catalog blocker; do not create a new operationId to retry. If an active Operation handle was returned, let the daemon recover it and await automatic completion.'
    );
  });

  it('recovers the same accepted chat target after catalog failure without appending again', async () => {
    const args = {
      operationId: 'accepted-chat-catalog-failure',
      sessionId: targetSession.id,
      prompt: 'continue',
    };
    let accepted: { state: string; items: LodyOperationItemResult[] } | undefined;
    mocks.accept.mockImplementation((input: { items: LodyOperationItemResult[] }) => {
      accepted = { state: 'active', items: input.items };
      return { operation: accepted, claimedItemIndexes: [0] };
    });
    const error = new MachineFlockReadUnavailableError({
      message: 'missing model',
      cause: new FlockSyncTimeoutError('catalog unavailable'),
    });
    mocks.sendSessionChatResult.mockRejectedValue(error);
    const first = await callAndMapMcpError(() => startSessionChatOperation(args));
    expectSyncErrorResult(first, error.toLodyError().message);
    expect(accepted).toEqual({
      state: 'active',
      items: [
        expect.objectContaining({
          status: 'active',
          target: { sessionId: targetSession.id, userTurnId: expect.any(String) },
        }),
      ],
    });
    mocks.findMatchingRetry.mockReturnValue(accepted);
    mocks.snapshot.mockImplementation((operation) => operation);
    mocks.sendSessionChatResult.mockImplementation(() => {
      throw new Error('an accepted retry must not append another prompt');
    });
    expect(await startSessionChatOperation(args)).toEqual(accepted);
  });
});

describe('chat Machine offline verdicts', () => {
  const remoteSession = {
    ...targetSession,
    id: 'remote-session-id',
    machineId: 'remote-machine-id',
  };
  const offline = {
    code: 'MACHINE_OFFLINE',
    message: 'Target Machine is offline: remote-machine-id',
    retryable: true,
  };
  let stored: { state: string; items: LodyOperationItemResult[] } | undefined;
  let delivered: string[];

  const errorOf = (result: ReturnType<typeof mcpErrorResult>) => {
    const content = result.content[0];
    if (!content || content.type !== 'text') throw new Error('expected text result');
    return (JSON.parse(content.text) as { error: unknown }).error;
  };

  beforeEach(() => {
    stored = undefined;
    delivered = [];
    mocks.getDocMeta.mockImplementation(async (roomId: string) => {
      const session = [requesterSession, remoteSession].find(
        (candidate) => getSessionRoomId(candidate.id as SessionId) === roomId
      );
      return session ? { meta: session } : undefined;
    });
    mocks.validateSessionChatTarget.mockResolvedValue(remoteSession);
    mocks.accept.mockImplementation((input: { items: LodyOperationItemResult[] }) => {
      stored = { state: 'active', items: input.items };
      return {
        operation: stored,
        claimedItemIndexes: input.items.flatMap((item, index) =>
          item.status === 'active' ? [index] : []
        ),
      };
    });
    mocks.sendSessionChatResult.mockImplementation(
      async (
        _auth: unknown,
        _workspace: unknown,
        _manager: unknown,
        sessionId: string,
        prompt: string,
        _config: unknown,
        _output: unknown,
        _requester: unknown,
        orchestration: { userTurnId: string }
      ) => {
        delivered.push(`${sessionId}:${prompt}`);
        return { sessionId, userTurnId: orchestration.userTurnId };
      }
    );
    mocks.get.mockImplementation(() => stored);
    mocks.snapshot.mockImplementation((operation) => operation);
  });

  it('keeps an accepted chat active for replay when its Machine goes offline before delivery', async () => {
    mocks.sendSessionChatResult.mockRejectedValue(
      new MachineOfflineError({ machineId: 'remote-machine-id' })
    );

    const result = await startSessionChatOperation({
      operationId: 'offline-before-materialization',
      sessionId: remoteSession.id,
      prompt: 'continue',
    });

    expect(result).toEqual({
      state: 'active',
      items: [expect.objectContaining({ status: 'active', inputDurable: false })],
    });
  });

  it('hands off an accepted chat for daemon replay on post-accept transient sync failure', async () => {
    mocks.sendSessionChatResult.mockRejectedValue(
      new WorkspaceSyncUnavailableError({
        message: 'Document sync failed: ECONNRESET',
        cause: new Error('ECONNRESET'),
      })
    );

    const result = await startSessionChatOperation({
      operationId: 'sync-error-after-accept',
      sessionId: remoteSession.id,
      prompt: 'continue',
    });

    expect(result).toEqual({
      state: 'active',
      items: [expect.objectContaining({ status: 'active', inputDurable: false })],
    });
  });

  it('keeps the validator offline verdict retryable instead of COMMAND_REJECTED', async () => {
    mocks.validateSessionChatTarget.mockRejectedValue(
      new MachineOfflineError({ machineId: 'remote-machine-id' })
    );

    const single = await callAndMapMcpError(() =>
      startSessionChatOperation({
        operationId: 'went-offline-chat',
        sessionId: remoteSession.id,
        prompt: 'continue',
      })
    );
    expect(errorOf(single)).toEqual(offline);
    expect(stored).toBeUndefined();

    await startSessionChatManyOperation({
      operationId: 'went-offline-batch',
      items: [{ sessionId: remoteSession.id, prompt: 'continue' }],
    });
    expect(stored?.items).toEqual([expect.objectContaining({ status: 'failed', error: offline })]);
    expect(delivered).toEqual([]);
  });

  it('keeps access and archive rejections as their original errors', async () => {
    const accessError = new MachineAccessVerificationError(false, 1, new Error('Unauthorized'));
    mocks.validateSessionChatTarget.mockRejectedValue(accessError);
    const access = await callAndMapMcpError(() =>
      startSessionChatOperation({
        operationId: 'denied-chat',
        sessionId: remoteSession.id,
        prompt: 'continue',
      })
    );
    expect(errorOf(access)).toEqual({
      code: 'MACHINE_ACCESS_CHECK_FAILED',
      message: accessError.message,
      retryable: false,
    });

    const archived = `Session ${remoteSession.id} is archived. Restore it before chatting.`;
    mocks.validateSessionChatTarget.mockRejectedValue(new Error(archived));
    const single = await callAndMapMcpError(() =>
      startSessionChatOperation({
        operationId: 'archived-chat',
        sessionId: remoteSession.id,
        prompt: 'continue',
      })
    );
    expect(errorOf(single)).toEqual({
      code: 'COMMAND_REJECTED',
      message: archived,
      retryable: false,
    });
    expect(stored).toBeUndefined();

    await startSessionChatManyOperation({
      operationId: 'archived-batch',
      items: [{ sessionId: remoteSession.id, prompt: 'continue' }],
    });
    expect(stored?.items).toEqual([
      expect.objectContaining({
        status: 'failed',
        error: { code: 'INVALID_ITEM', message: archived, retryable: false },
      }),
    ]);
    expect(delivered).toEqual([]);
  });
});

describe('session create prevalidation failures', () => {
  const syncFailures = [
    {
      name: 'workspace sync',
      retryable: true,
      error: new WorkspaceSyncUnavailableError({
        message: 'prewrite sync failed',
        cause: new Error('transport unavailable'),
      }),
    },
    {
      name: 'timed-out machine Flock read',
      retryable: true,
      error: new MachineFlockReadUnavailableError({
        message: 'machine Flock read failed',
        cause: new FlockSyncTimeoutError('synthetic deadline'),
      }),
    },
    {
      name: 'unclassified machine Flock read',
      retryable: false,
      error: new MachineFlockReadUnavailableError({
        message: 'machine Flock read failed',
        cause: new Error('unclassified failure'),
      }),
    },
  ];

  it('preserves omitted, empty, and explicit MCP selections through batch creation', async () => {
    let acceptedInput:
      | {
          items: LodyOperationItemResult[];
          frozenContinuationConfig: { targetDispatchConfigs: unknown[] };
          canonicalCommand: { items: Record<string, unknown>[] };
        }
      | undefined;
    mocks.accept.mockImplementation((input: unknown) => {
      acceptedInput = input as NonNullable<typeof acceptedInput>;
      return { operation: { ...acceptedInput, state: 'active' }, claimedItemIndexes: [0, 1, 2] };
    });
    mocks.snapshot.mockImplementation((operation: unknown) => operation);
    mocks.validateSessionCreateOptions.mockImplementation(
      ({ dispatchConfig }: { dispatchConfig: unknown }) => dispatchConfig
    );
    const createdConfigs: unknown[] = [];
    mocks.createSessionResult.mockImplementation(
      async (_auth, _workspace, _manager, _prompt, options, dispatchConfig) => {
        createdConfigs.push(dispatchConfig);
        return { sessionId: options.sessionId, userTurnId: options.userTurnId };
      }
    );

    await startSessionCreateManyOperation({
      operationId: 'mcp-selection-batch',
      items: [
        { prompt: 'use target defaults' },
        { prompt: 'select none', mcpServerIds: [] },
        { prompt: 'select servers', mcpServerIds: ['server-a', 'server-b'] },
      ],
    });

    expect(acceptedInput?.canonicalCommand.items.map((item) => item.mcpServerIds)).toEqual([
      undefined,
      [],
      ['server-a', 'server-b'],
    ]);
    const selection = (config: unknown) =>
      config && typeof config === 'object' && 'mcpServerIds' in config
        ? config.mcpServerIds
        : undefined;
    expect(acceptedInput?.frozenContinuationConfig.targetDispatchConfigs.map(selection)).toEqual([
      undefined,
      [],
      ['server-a', 'server-b'],
    ]);
    expect(createdConfigs.map(selection)).toEqual([undefined, [], ['server-a', 'server-b']]);
  });

  it.each([
    { field: 'builtinDefaultModeId', value: 'agent-auto-review' },
    { field: 'inheritedBuiltinDefaultModeId', value: 'agent-auto-review' },
    { field: 'inheritedDispatchConfig', value: { modelId: 'stale-model' } },
  ])(
    'does not accept internal $field provenance from public MCP create inputs',
    ({ field, value }) => {
      expect(
        __lodyMcpServerInternals.SessionCreateToolInputSchema.safeParse({
          operationId: 'explicit-marker',
          prompt: 'start',
          [field]: value,
        }).success
      ).toBe(false);
      expect(
        __lodyMcpServerInternals.SessionCreateManyToolInputSchema.safeParse({
          operationId: 'explicit-marker-batch',
          items: [{ prompt: 'start', [field]: value }],
        }).success
      ).toBe(false);
    }
  );

  it.each(syncFailures)(
    'preserves $name error classification through single create before acceptance',
    async ({ error, retryable }) => {
      mocks.validateSessionCreateOptions.mockRejectedValue(error);

      const result = await callAndMapMcpError(() =>
        startSessionCreateOperation({
          operationId: 'single-create-operation',
          prompt: 'start a new session',
          agentConfigId: 'agent-config-id',
        })
      );

      expectSyncErrorResult(result, error.toLodyError().message, retryable);
      expect(mocks.accept).not.toHaveBeenCalled();
      expect(mocks.createSessionResult).not.toHaveBeenCalled();
    }
  );

  it.each(syncFailures.filter((failure) => failure.retryable))(
    'aborts a mixed create batch before acceptance or dispatch when $name is unavailable',
    async ({ error, retryable }) => {
      mocks.validateSessionCreateOptions.mockResolvedValueOnce({}).mockRejectedValueOnce(error);

      const result = await callAndMapMcpError(() =>
        startSessionCreateManyOperation({
          operationId: 'batch-create-operation',
          items: [
            { label: 'valid', prompt: 'first session', agentConfigId: 'valid-config' },
            { label: 'unavailable', prompt: 'second session', agentConfigId: 'unavailable-config' },
          ],
        })
      );

      expectSyncErrorResult(
        result,
        `Create item 2 ("unavailable"): ${error.toLodyError().message}`,
        retryable
      );
      expect(mocks.accept).not.toHaveBeenCalled();
      expect(mocks.createSessionResult).not.toHaveBeenCalled();
    }
  );

  it.each([
    new Error('private unknown transport failure'),
    new RepoTransportError('private permanent transport failure', {
      code: 'internal',
      phase: 'sync',
      retryable: false,
    }),
  ])(
    'keeps permanent or unknown catalog failures per-item and dispatches valid siblings',
    async (cause) => {
      const error = new MachineFlockReadUnavailableError({
        message: 'private diagnostic',
        cause,
        selection: { kind: 'ACP model', id: 'missing-model' },
      });
      let operation: { state: string; items: LodyOperationItemResult[] } | undefined;
      mocks.accept.mockImplementation((input: { items: LodyOperationItemResult[] }) => {
        operation = { state: 'active', items: input.items };
        return { operation, claimedItemIndexes: [0] };
      });
      mocks.markItemInputDurable.mockImplementation(
        (_requester: string, _operation: string, index: number) => {
          const item = operation?.items[index];
          if (item?.status === 'active') item.inputDurable = true;
        }
      );
      mocks.get.mockImplementation(() => operation);
      mocks.snapshot.mockImplementation((stored: typeof operation) => stored);
      mocks.createSessionResult.mockResolvedValue({ sessionId: 'created-session' });
      mocks.validateSessionCreateOptions.mockResolvedValueOnce({}).mockRejectedValueOnce(error);
      const result = await startSessionCreateManyOperation({
        operationId: 'mixed-permanent-create',
        items: [
          { label: 'valid', prompt: 'first session', agentConfigId: 'valid-config' },
          { label: 'unavailable', prompt: 'second session', agentConfigId: 'unavailable-config' },
        ],
      });
      expect(result).toMatchObject({
        state: 'active',
        items: [
          { status: 'active', label: 'valid', inputDurable: true },
          {
            status: 'failed',
            label: 'unavailable',
            error: {
              code: 'SYNC_UNAVAILABLE',
              retryable: false,
              message: `Create item 2 ("unavailable"): ${error.toLodyError().message}`,
            },
          },
        ],
      });
      expect(mocks.createSessionResult).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(result)).toContain('missing-model');
      expect(JSON.stringify(result)).not.toContain('private');
    }
  );

  it('maps a real Repo HTTP server_error through ACP prevalidation to retryable MCP output', async () => {
    vi.stubEnv('LODY_LORO_AUTO_RECONNECT_INTERVAL_MS', '0');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('private-body-sentinel', {
            status: 503,
            headers: { 'x-request-id': 'synthetic-request' },
          })
      )
    );
    const repo = await LoroRepo.create({});
    const workspaceId = 'workspace-id' as WorkspaceId;
    const agentConfig: AgentConfigMeta = {
      id: 'unavailable-config',
      machineId: 'machine-id',
      name: 'Synthetic',
      cliType: 'builtin',
      agentType: 'codex',
    };
    const adapter = new StreamsTransportAdapter({
      bucketId: 'test-bucket',
      baseUrl: 'https://streams.invalid',
      auth: async () => 'private-token-sentinel',
      persistence: { mode: 'ephemeral' },
      flockDocStreamId: (id) => id,
    });
    let manager: LoroDocumentManager | undefined;
    try {
      await repo.addTransport('streams', adapter);
      const sync = vi.spyOn(repo, 'sync');
      manager = new LoroDocumentManager({
        repo,
        workspaceId,
        userId: 'requester-user-id',
        metaSub: null,
        remoteStreamsAttached: true,
        logger: getLogger('catalog-http-503-test'),
      });
      const activeManager = manager;
      mocks.validateSessionCreateOptions.mockImplementation(() =>
        resolveEffectiveSessionCreateDispatchConfig({
          manager: activeManager,
          workspaceId,
          agentConfig,
          dispatchConfig: { modelId: 'missing-model', mcpServerIds: [] },
        })
      );
      const result = await callAndMapMcpError(() =>
        startSessionCreateManyOperation({
          operationId: 'real-server-error-create',
          items: [{ label: 'server-error', prompt: 'start', agentConfigId: agentConfig.id }],
        })
      );
      const transportError = await sync.mock.results[0]?.value.catch((error: unknown) => error);
      expect(transportError).toBeInstanceOf(RepoTransportError);
      expect(transportError).toMatchObject({
        code: 'internal',
        streamsCode: 'server_error',
        retryable: true,
        streamsContext: { source: 'http', status: 503 },
      });
      const response = JSON.parse(result.content[0].text);
      expect(response).toMatchObject({
        ok: false,
        error: { code: 'SYNC_UNAVAILABLE', retryable: true },
      });
      expect(response.error.message).toContain('Create item 1 ("server-error")');
      expect(response.error.message).toContain('missing-model');
      expect(response.error.message).not.toContain('private');
      expect(mocks.accept).not.toHaveBeenCalled();
      expect(mocks.createSessionResult).not.toHaveBeenCalled();
    } finally {
      if (manager) await manager.cleanUp({ fast: true });
      else await repo.destroy();
    }
  });

  it.each([
    {
      name: 'unsupported model',
      error: new Error('Unsupported ACP model for the selected agent: unsupported-model.'),
      code: 'INVALID_ITEM',
    },
    {
      name: 'denied access verification',
      error: new MachineAccessVerificationError(false, 1, new Error('Unauthorized')),
      code: 'MACHINE_ACCESS_CHECK_FAILED',
    },
  ])('keeps $name failures as permanent batch item results', async ({ error, code }) => {
    let operation:
      | {
          state: 'active' | 'finished';
          items: LodyOperationItemResult[];
          completion?: LodyOperationCompletion;
        }
      | undefined;
    mocks.accept.mockImplementation((input: { items: LodyOperationItemResult[] }) => {
      operation = { state: 'active', items: input.items };
      return { operation, claimedItemIndexes: [] };
    });
    mocks.finish.mockImplementation(
      (_sessionId: string, _operationId: string, completion: LodyOperationCompletion) => {
        if (!operation) throw new Error('cannot finish an unaccepted operation');
        operation.state = 'finished';
        operation.completion = completion;
      }
    );
    mocks.get.mockImplementation(() => operation);
    mocks.snapshot.mockImplementation((stored: NonNullable<typeof operation>) => ({
      state: stored.state,
      completion: stored.completion,
    }));
    mocks.validateSessionCreateOptions.mockRejectedValue(error);

    const result = await startSessionCreateManyOperation({
      operationId: 'permanent-create-operation',
      items: [{ label: 'invalid', prompt: 'start a session', agentConfigId: 'agent-config-id' }],
    });

    expect(result).toEqual({
      state: 'finished',
      completion: {
        type: 'result',
        value: {
          items: [
            {
              status: 'failed',
              label: 'invalid',
              error: { code, message: error.message, retryable: false },
            },
          ],
        },
      },
    });
    expect(mocks.createSessionResult).not.toHaveBeenCalled();
  });
});

describe('scoped completed work batch reader', () => {
  it('reads only the invoking user fixed batch and rejects cross-batch cursors', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lody-batch-reader-'));
    const actual = await vi.importActual<typeof import('@/orchestration/operation-store')>(
      '@/orchestration/operation-store'
    );
    const store = new actual.LodyOperationStore(path.join(root, 'operations.sqlite3'));
    const handlers: SessionToolHandlers = new Map();
    const server = buildSessionToolServer(handlers);
    const input = {
      workspaceId: 'workspace-id',
      sessionId: requesterSession.id,
      userId: requesterSession.userId,
      inputId: 'requester-turn-id',
      kind: 'human' as const,
      config: { prompt: 'new request' },
    };
    try {
      store.inbox.activate(input.workspaceId, 'owner');
      for (let n = 0; n < 3; n++) {
        store.accept({
          workspaceId: input.workspaceId as WorkspaceId,
          ownerMachineId: 'machine-id' as never,
          requesterSessionId: input.sessionId as SessionId,
          requesterUserId: input.userId,
          operationId: `read-${n}`,
          kind: 'session_chat',
          canonicalCommand: { n },
          frozenContinuationConfig: { inputConfig: {} },
          initiatorChainDepth: 0,
          createdAt: '2026-10-12T00:00:00Z',
          deadlineAt: '2026-10-13T00:00:00Z',
          items: [],
        });
        store.finish(input.sessionId as SessionId, `read-${n}`, {
          type: 'result',
          value: { items: [] },
        });
      }
      store.inbox.accept(input);
      const batch = store.inbox.prepare(input, 'owner')!;
      mocks.operationInbox.mockReturnValue(store.inbox);
      const handler = handlers.get('lody_operation')!;
      const decode = (result: Awaited<ReturnType<typeof handler>>) =>
        JSON.parse((result.content[0] as { text: string }).text);
      const first = decode(
        await handler({ action: 'batch', arguments: { batchId: batch.batchId, limit: 1 } })
      );
      expect(first.items.map((i: { operationId: string }) => i.operationId)).toEqual(['read-0']);
      const second = decode(
        await handler({
          action: 'batch',
          arguments: { batchId: batch.batchId, limit: 1, cursor: first.nextCursor },
        })
      );
      expect(second.items.map((i: { operationId: string }) => i.operationId)).toEqual(['read-1']);
      store.inbox.abandonInput(input.workspaceId, input.sessionId, input.inputId);
      const nextInput = { ...input, inputId: 'next-user-turn' };
      store.inbox.accept(nextInput);
      const nextBatch = store.inbox.prepare(nextInput, 'owner')!;
      const invalid = decode(
        await handler({
          action: 'batch',
          arguments: { batchId: nextBatch.batchId, limit: 1, cursor: first.nextCursor },
        })
      );
      expect(invalid.ok).toBe(false);
      expect(JSON.stringify(invalid)).toContain('CURSOR_INVALID');
      mocks.activeInvocation.mockReturnValue({
        type: 'session/active-invocation-context',
        sessionId: input.sessionId,
        active: true,
        requesterUserId: 'other-user',
        sourceTurnId: input.inputId,
        inputConfig: {},
      });
      expect(
        decode(await handler({ action: 'batch', arguments: { batchId: batch.batchId } }))
      ).toMatchObject({
        ok: false,
        error: { code: 'BATCH_NOT_FOUND' },
      });
      expect(store.inbox.getBatch(batch.batchId, input)?.state).toBe('superseded');
      expect(store.inbox.members(batch)).toHaveLength(3);
    } finally {
      await server.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('trigger Role allowlist enforcement on lody_session_chat', () => {
  it('enforces allowedRoleIds on single durable, single legacy, and batch chat targets including cleared-role sessions', async () => {
    const { OrchestrationConnection } = await import('@/orchestration/platform/database');
    const { BotTriggerService } = await import('@/automations/connectors/service');
    const { InMemoryConnectorSecretStore } = await import('@/automations/connectors/secret-store');
    const { initBotConnectorSchema } = await import('@/automations/connectors/schema');

    const root = await mkdtemp(path.join(os.tmpdir(), 'lody-trigger-chat-role-'));
    const actualStore = await vi.importActual<typeof import('@/orchestration/operation-store')>(
      '@/orchestration/operation-store'
    );
    const store = new actualStore.LodyOperationStore(path.join(root, 'operations.sqlite3'));
    mocks.accept.mockImplementation(store.accept.bind(store));
    mocks.findMatchingRetry.mockImplementation(store.findMatchingRetry.bind(store));
    mocks.snapshot.mockImplementation(store.snapshot.bind(store));
    mocks.get.mockImplementation(store.get.bind(store));
    mocks.finish.mockImplementation(store.finish.bind(store));
    mocks.markItemInputDurable.mockImplementation(store.markItemInputDurable.bind(store));
    mocks.sendSessionChatResult.mockImplementation(
      async (
        _auth,
        _workspace,
        _manager,
        sessionId: string,
        _prompt: string,
        _config,
        _output,
        _wait,
        options
      ) => ({
        sessionId,
        workspaceId: 'workspace-id',
        machineId: 'machine-id',
        userTurnId: options?.userTurnId ?? 'legacy-turn',
      })
    );

    const triggerSessionId = 'bot-trigger-session-id' as SessionId;
    const allowedTargetId = 'target-allowed-role' as SessionId;
    const disallowedTargetId = 'target-disallowed-role' as SessionId;
    const noRoleTargetId = 'target-no-role' as SessionId;
    const clearedRoleTargetId = 'target-cleared-role' as SessionId;

    const triggerSessionMeta = {
      id: triggerSessionId,
      machineId: 'machine-id',
      userId: requesterSession.userId,
      cliType: 'builtin' as const,
      agentType: 'codex',
      bot: { version: 1, botId: 'bot-1', contextKind: 'trigger' as const },
    };
    const allowedTargetMeta = {
      id: allowedTargetId,
      machineId: 'machine-id',
      userId: requesterSession.userId,
      cliType: 'builtin' as const,
      agentType: 'codex',
      agentRoleId: 'role-triage',
    };
    const disallowedTargetMeta = {
      id: disallowedTargetId,
      machineId: 'machine-id',
      userId: requesterSession.userId,
      cliType: 'builtin' as const,
      agentType: 'codex',
      agentRoleId: 'role-admin',
    };
    const noRoleTargetMeta = {
      id: noRoleTargetId,
      machineId: 'machine-id',
      userId: requesterSession.userId,
      cliType: 'builtin' as const,
      agentType: 'codex',
    };
    const clearedRoleTargetMeta = {
      id: clearedRoleTargetId,
      machineId: 'machine-id',
      userId: requesterSession.userId,
      cliType: 'builtin' as const,
      agentType: 'codex',
      agentRoleId: 'role-triage',
    };

    const allMetas = [
      triggerSessionMeta,
      allowedTargetMeta,
      disallowedTargetMeta,
      noRoleTargetMeta,
      clearedRoleTargetMeta,
    ];
    mocks.getDocMeta.mockImplementation(async (roomId: string) => {
      const found = allMetas.find(
        (candidate) => getSessionRoomId(candidate.id as SessionId) === roomId
      );
      return found ? { meta: found } : undefined;
    });

    const makeSessionDocWithRoleHistory = (
      sessionId: SessionId,
      roleId: string | null | undefined
    ) => {
      const doc = new LoroDoc();
      const historyWriter = createHistoryWriter(doc);
      if (roleId !== undefined) {
        historyWriter.append({
          id: `turn-${sessionId}`,
          role: 'user',
          timestamp: '2026-12-24T00:00:00Z',
          status: 'handled',
          finished: true,
          userId: requesterSession.userId,
          items: [{ type: 'text', text: 'initial turn' }],
          inputConfig: { prompt: 'initial turn', agentRoleId: roleId as never },
        });
      }
      const data = createLoroSessionData({ sessionId, doc, writer: historyWriter });
      return {
        sessionData: data,
        getMetaState: async () => allMetas.find((candidate) => candidate.id === sessionId) ?? {},
      };
    };

    const makeTriggerSessionDoc = () => {
      const doc = new LoroDoc();
      const historyWriter = createHistoryWriter(doc);
      historyWriter.append({
        id: 'trigger-wake-turn-1',
        role: 'user',
        timestamp: '2026-12-24T00:00:00Z',
        status: 'handled',
        finished: true,
        userId: requesterSession.userId,
        author: { v: 1, kind: 'human', userId: requesterSession.userId },
        items: [{ type: 'text', text: 'trigger wake prompt' }],
        inputConfig: { prompt: 'trigger wake prompt' },
      });
      const data = createLoroSessionData({
        sessionId: triggerSessionId,
        doc,
        writer: historyWriter,
      });
      return {
        sessionData: data,
        getMetaState: async () => triggerSessionMeta,
      };
    };

    const docsBySessionId = new Map<SessionId, ReturnType<typeof makeSessionDocWithRoleHistory>>([
      [triggerSessionId, makeTriggerSessionDoc()],
      [allowedTargetId, makeSessionDocWithRoleHistory(allowedTargetId, 'role-triage')],
      [disallowedTargetId, makeSessionDocWithRoleHistory(disallowedTargetId, 'role-admin')],
      [noRoleTargetId, makeSessionDocWithRoleHistory(noRoleTargetId, undefined)],
      [clearedRoleTargetId, makeSessionDocWithRoleHistory(clearedRoleTargetId, null)],
    ]);
    mocks.sessionDoc.mockImplementation((sessionId?: SessionId) =>
      sessionId ? docsBySessionId.get(sessionId) : undefined
    );

    const triggerDbPath = path.join(root, 'bot-triggers.sqlite3');
    const seedConn = new OrchestrationConnection({ kind: 'disk', path: triggerDbPath });
    initBotConnectorSchema(seedConn);
    const seedPolicyJson = JSON.stringify({
      mode: 'auto_delegate',
      allowedRoleIds: ['role-triage'],
      maxChildrenPerRun: 3,
    });
    const seedNow = Date.parse('2026-12-24T00:00:00Z');
    seedConn.raw
      .prepare(
        `INSERT INTO bot_triggers (
          id, bot_id, bot_session_id, owner_user_id, plugin_id, title, enabled, instruction, policy_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'trg_role_restricted',
        'bot-1',
        triggerSessionId,
        requesterSession.userId,
        'github',
        'Role Restricted Trigger',
        1,
        'Triage issues',
        seedPolicyJson,
        seedNow,
        seedNow
      );
    seedConn.raw
      .prepare(
        `INSERT INTO bot_trigger_turns (
          user_turn_id, bot_session_id, trigger_id, policy_json, dispatched_children, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        'trigger-wake-turn-1',
        triggerSessionId,
        'trg_role_restricted',
        seedPolicyJson,
        0,
        seedNow
      );
    seedConn.close();

    const manager = {
      repo: { getDocMeta: mocks.getDocMeta },
      getOrCreateSessionDoc: async (sessionId: SessionId) =>
        docsBySessionId.get(sessionId) ?? { getMetaState: async () => ({}) },
    } as unknown as LoroDocumentManager;
    const triggerService = new BotTriggerService({
      location: { kind: 'disk', path: triggerDbPath },
      secretStore: new InMemoryConnectorSecretStore(),
      manager,
      workspaceId: 'workspace-id' as WorkspaceId,
      machineId: 'machine-id' as MachineId,
      userId: requesterSession.userId,
      logger: getLogger('test-trigger-chat-role'),
    });

    mocks.activeInvocation.mockReturnValue({
      type: 'session/active-invocation-context' as const,
      sessionId: triggerSessionId,
      active: true as const,
      requesterUserId: requesterSession.userId,
      sourceTurnId: 'trigger-wake-turn-1',
      inputConfig: {},
    });

    const handlers: SessionToolHandlers = new Map();
    const server = buildSessionToolServer(handlers);
    const chatHandler = handlers.get('lody_session_chat')!;
    const decode = (result: Awaited<ReturnType<typeof chatHandler>>) =>
      JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
    const callChat = (input: Record<string, unknown>) =>
      runWithDaemonWorkspace(
        {
          workspaceId: 'workspace-id' as WorkspaceId,
          machineId: 'machine-id' as MachineId,
          userId: requesterSession.userId,
          manager,
          readInvocation: mocks.activeInvocation,
          botTriggers: triggerService,
        },
        () =>
          runWithMcpSessionContext(
            {
              machineId: 'machine-id',
              workspaceId: 'workspace-id',
              sessionId: triggerSessionId,
            },
            () => chatHandler(input)
          )
      );

    try {
      // 1. Disallowed Role target rejected on single durable chat without consuming budget
      const disallowedSingle = decode(
        await callChat({
          operationId: 'op-chat-disallowed',
          sessionId: disallowedTargetId,
          prompt: 'run admin action',
        })
      );
      expect(disallowedSingle.ok).toBe(false);
      expect(JSON.stringify(disallowedSingle)).toContain('TRIGGER_ROLE_NOT_ALLOWED');
      expect(mocks.sendSessionChatResult).not.toHaveBeenCalled();

      // 2. Session without a Role rejected
      const noRoleSingle = decode(
        await callChat({
          operationId: 'op-chat-norole',
          sessionId: noRoleTargetId,
          prompt: 'run general action',
        })
      );
      expect(noRoleSingle.ok).toBe(false);
      expect(JSON.stringify(noRoleSingle)).toContain('TRIGGER_ROLE_NOT_ALLOWED');

      // 3. Session originally created with allowed Role but later cleared (agentRoleId: null) rejected
      const clearedRoleSingle = decode(
        await callChat({
          operationId: 'op-chat-cleared',
          sessionId: clearedRoleTargetId,
          prompt: 'run overridden session',
        })
      );
      expect(clearedRoleSingle.ok).toBe(false);
      expect(JSON.stringify(clearedRoleSingle)).toContain('TRIGGER_ROLE_NOT_ALLOWED');

      // 4. Legacy single chat (wait=true, no operationId) also enforces Role allowlist
      const disallowedLegacy = decode(
        await callChat({
          sessionId: disallowedTargetId,
          prompt: 'legacy bypass attempt',
          wait: true,
        })
      );
      expect(disallowedLegacy.ok).toBe(false);
      expect(JSON.stringify(disallowedLegacy)).toContain('TRIGGER_ROLE_NOT_ALLOWED');
      expect(mocks.sendSessionChatResult).not.toHaveBeenCalled();

      // 5. Batch chat rejects whole batch when any active target has a disallowed Role
      const disallowedBatch = decode(
        await callChat({
          operationId: 'op-chat-batch-mixed',
          items: [
            { sessionId: allowedTargetId, prompt: 'triage item' },
            { sessionId: disallowedTargetId, prompt: 'admin item' },
          ],
        })
      );
      expect(disallowedBatch.ok).toBe(false);
      expect(JSON.stringify(disallowedBatch)).toContain('TRIGGER_ROLE_NOT_ALLOWED');
      expect(mocks.sendSessionChatResult).not.toHaveBeenCalled();

      // 6. Single durable chat to allowed Role succeeds (budget: 1 / 3)
      const allowedSingle = decode(
        await callChat({
          operationId: 'op-chat-allowed-1',
          sessionId: allowedTargetId,
          prompt: 'triage single',
        })
      );
      expect(allowedSingle).toMatchObject({ id: 'op-chat-allowed-1', state: 'active' });
      expect(mocks.sendSessionChatResult).toHaveBeenCalledTimes(1);

      // 7. Batch chat to allowed Role targets succeeds (budget: 3 / 3)
      const allowedBatch = decode(
        await callChat({
          operationId: 'op-chat-batch-allowed',
          items: [
            { sessionId: allowedTargetId, prompt: 'triage batch 1' },
            { sessionId: allowedTargetId, prompt: 'triage batch 2' },
          ],
        })
      );
      expect(allowedBatch).toMatchObject({ id: 'op-chat-batch-allowed', state: 'active' });
      expect(mocks.sendSessionChatResult).toHaveBeenCalledTimes(3);

      // 8. Next chat exceeds maxChildrenPerRun (3 / 3 already used)
      const overBudget = decode(
        await callChat({
          operationId: 'op-chat-over-budget',
          sessionId: allowedTargetId,
          prompt: 'fourth dispatch',
        })
      );
      expect(overBudget.ok).toBe(false);
      expect(JSON.stringify(overBudget)).toContain('TRIGGER_BUDGET_EXCEEDED');
    } finally {
      await server.close();
      await triggerService.dispose();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
