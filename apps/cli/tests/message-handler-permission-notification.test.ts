import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { withHistoryPort } from './history-port-fixture';
import { describe, expect, it, vi } from 'vitest';

import {
  LODY_PRESENCE_TTL_MS,
  SessionStatusFactory,
  getServerNow,
  type LodyPresenceStateMap,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';

import { MessageHandler } from '../src/lib/message-handler';
import { TonboHoldManager, type TonboHoldTimers } from '../src/lib/tonbo-hold';
import type { LoroDocumentManager } from '../src/lib/loro/doc';
import type { SessionManager } from '../src/session/session-manager';
import type { Logger } from '../src/utils/logger';
import type { CloudNotificationsPort } from '@lody/platform';
import { createTestCloudPort } from './test-cloud-port';

/**
 * Mark a session as having active presence so permission resolution is allowed
 * to restore `running` (see session-activity-status.ts). Permission requests
 * happen while a visible turn is active.
 */
const injectActivePresence = (handler: MessageHandler, sessionId: SessionId): void => {
  (
    handler as unknown as {
      startSessionActivePresence: (id: SessionId) => void;
    }
  ).startSessionActivePresence(sessionId);
};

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

/**
 * Give a fake session doc the session-data surface `subscribeSessionChanges`
 * needs. The fakes drive change notification through their own
 * `mirror.subscribe`; history reads still go through the fake's `getHistory`, so
 * the observe stream is inert.
 */
const withSessionData = <T extends object>(doc: T): T => {
  Object.assign(doc, {
    sessionData: {
      history: {
        count: async () => 0,
        readAt: async () => ({ state: 'missing' as const }),
        readTurn: async () => ({ state: 'missing' as const }),
        readRange: async () => [],
        readDirectory: async () => [],
        observe: () => ({ initial: Promise.resolve([]), unsubscribe: () => {} }),
      },
      commands: {},
      durability: { waitDurable: async () => {} },
    },
  });
  return withHistoryPort(doc);
};

const createNotificationPort = (
  overrides: Partial<CloudNotificationsPort> = {}
): CloudNotificationsPort => ({
  notifySessionCompleted: async () => {},
  notifyPermissionRequested: async () => {},
  recordPermissionRequested: async () => {},
  resolvePermissionRequested: async () => {},
  syncLiveActivitySummary: async () => ({ sent: false }),
  ...overrides,
});

const focusedDesktopPresence = (
  userId: string,
  updatedAt: number = getServerNow()
): LodyPresenceStateMap => ({
  [`desktop:${userId}:instance-1`]: {
    kind: 'desktop-foreground',
    userId,
    instanceId: 'instance-1' as never,
    updatedAt,
  },
});

describe('MessageHandler completion push with desktop foreground presence', () => {
  const setup = (options: {
    hosted?: () => LodyPresenceStateMap[];
    own?: LodyPresenceStateMap;
  }) => {
    const sessionId = 's-1' as SessionId;
    const sessionDoc = withSessionData(
      withHistoryPort({
        getMetaState: vi.fn(async () => ({
          title: 'My Session',
          userId: 'u-1',
          cliType: 'claude',
        })),
        getHistory: vi.fn(() => []),
        mirror: { subscribe: vi.fn(() => () => {}), getState: () => ({ history: [] }) },
      })
    );
    const workspaceDocument = {
      sessions: new Map<SessionId, unknown>(),
      repo: {
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        getDocMeta: vi.fn(async () => ({ meta: { needToArchiveSessions: {} } })),
      },
      getOrCreateSessionDoc: vi.fn(async () => sessionDoc),
      isTransportConnected: vi.fn(() => true),
      publishSessionPresence: vi.fn(),
      clearSessionPresence: vi.fn(),
      getPresenceStates: vi.fn(() => options.own ?? null),
    };
    const sessionManager = {
      on: vi.fn(),
      setRequestPermissionHandler: vi.fn(),
      hasSession: vi.fn(() => false),
    };
    const notifySessionCompleted = vi.fn(async () => {});
    const syncLiveActivitySummary = vi.fn(async () => ({ sent: true as const, ended: false }));
    const handler = new MessageHandler(
      sessionManager as unknown as SessionManager,
      workspaceDocument as unknown as LoroDocumentManager,
      createSilentLogger(),
      {
        token: 't',
        workspaceId: 'ws-1' as WorkspaceId,
        workspaceSlug: 'ws-slug',
        userId: 'u-1',
        machineId: 'm-1',
        machineName: 'machine',
        cliVersion: '0.0.0',
        ...(options.hosted ? { readHostedPresenceStates: options.hosted } : {}),
        cloudPort: createTestCloudPort({
          notifications: createNotificationPort({
            notifySessionCompleted,
            syncLiveActivitySummary,
          }),
        }),
      }
    );
    const notify = () =>
      (
        handler as unknown as {
          notifyTurnOutcome: (
            sessionId: SessionId,
            userId: string,
            occurrenceId: string,
            outcome: 'succeeded'
          ) => Promise<void>;
        }
      ).notifyTurnOutcome(sessionId, 'u-1', 'turn-1', 'succeeded');
    return { notify, notifySessionCompleted, syncLiveActivitySummary };
  };

  it('skips the mobile push while the recipient has a focused desktop in any hosted workspace', async () => {
    const otherWorkspace = focusedDesktopPresence('u-1');
    const h = setup({ own: {}, hosted: () => [{}, otherWorkspace] });
    await h.notify();
    expect(h.notifySessionCompleted).not.toHaveBeenCalled();
    // The silent Live Activity summary still reflects the finished turn.
    expect(h.syncLiveActivitySummary).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another user is focused', () => focusedDesktopPresence('u-2')],
    [
      'the desktop entry expired',
      () => focusedDesktopPresence('u-1', getServerNow() - LODY_PRESENCE_TTL_MS),
    ],
    ['presence is unavailable', () => null],
  ])('sends the mobile push when %s', async (_label, own) => {
    const h = setup({ own: own() ?? undefined });
    await h.notify();
    expect(h.notifySessionCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 's-1', userId: 'u-1', outcome: 'succeeded' })
    );
  });

  it('sends the mobile push when reading hosted presence fails', async () => {
    const h = setup({
      hosted: () => {
        throw new Error('presence replica unavailable');
      },
    });
    await h.notify();
    expect(h.notifySessionCompleted).toHaveBeenCalledTimes(1);
  });
});

describe('MessageHandler permission notifications', () => {
  it('sends ordinary permission push independently of a successful silent Live Activity, even while the recipient desktop is focused', async () => {
    const logger = createSilentLogger();

    const sessionId = 's-1' as SessionId;
    const workspaceId = 'ws-1' as WorkspaceId;

    // Track subscription callbacks so we can trigger them
    const subscriptionCallbacks: Array<() => void> = [];

    let history: unknown[] = [
      {
        id: 'u-1',
        role: 'user',
        timestamp: new Date().toISOString(),
        read: true,
        userId: 'active-user',
        items: [{ type: 'text', text: 'hello' }],
        fileDiff: [],
        finished: true,
      },
      {
        id: 'turn-1',
        role: 'assistant',
        timestamp: new Date().toISOString(),
        read: undefined,
        userId: undefined,
        items: [],
        fileDiff: [],
      },
    ];
    const sessionDoc = withHistoryPort({
      updateHistory: vi.fn(async (updater: (prev: unknown[]) => unknown[]) => {
        history = updater(history);
      }),
      waitUntilSynced: vi.fn(async () => true),
      setLastMessageAt: vi.fn(async () => {}),
      setStatus: vi.fn(async () => {}),
      getMetaState: vi.fn(async () => ({
        title: 'My Session',
        userId: 'meta-user',
        cliType: 'claude',
      })),
      getHistory: vi.fn(() => history),
      mirror: {
        subscribe: vi.fn((callback: () => void) => {
          subscriptionCallbacks.push(callback);
          return () => {
            const idx = subscriptionCallbacks.indexOf(callback);
            if (idx >= 0) subscriptionCallbacks.splice(idx, 1);
          };
        }),
        getState: () => ({ history }),
      },
    });
    withSessionData(sessionDoc);

    const workspaceDocument = {
      sessions: new Map<SessionId, unknown>(),
      repo: {
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        getDocMeta: vi.fn(async () => ({ meta: { needToArchiveSessions: {} } })),
      },
      getOrCreateSessionDoc: vi.fn(async () => sessionDoc),
      isTransportConnected: vi.fn(() => true),
      publishSessionPresence: vi.fn(),
      clearSessionPresence: vi.fn(),
      // Desktop focus suppresses only completion pushes, never permission requests.
      getPresenceStates: vi.fn(() => focusedDesktopPresence('active-user')),
    };

    const sessionManager = {
      on: vi.fn(),
      setRequestPermissionHandler: vi.fn(),
      hasSession: vi.fn(() => false),
      terminateSession: vi.fn(),
      archiveSession: vi.fn(),
      cleanUp: vi.fn(),
      setSessionError: vi.fn(),
    };
    const notifyPermissionRequested = vi.fn(async () => {});
    const recordPermissionRequested = vi.fn(async () => {});
    const resolvePermissionRequested = vi.fn(async () => {});
    const syncLiveActivitySummary = vi.fn(async () => ({ sent: true as const, ended: false }));

    const handler = new MessageHandler(
      sessionManager as unknown as SessionManager,
      workspaceDocument as unknown as LoroDocumentManager,
      logger,
      {
        token: 't',
        workspaceId,
        workspaceSlug: 'ws-slug',
        userId: 'device-owner',
        machineId: 'm-1',
        machineName: 'machine',
        cliVersion: '0.0.0',
        cloudPort: createTestCloudPort({
          notifications: createNotificationPort({
            notifyPermissionRequested,
            recordPermissionRequested,
            resolvePermissionRequested,
            syncLiveActivitySummary,
          }),
        }),
      }
    );

    const request: RequestPermissionRequest = {
      sessionId,
      options: [{ kind: 'allow_once', name: 'Allow once', optionId: 'opt1' }],
      toolCall: { toolCallId: 'tc1', title: 'Read file', status: 'in_progress', kind: 'read' },
    };

    const host = handler as unknown as {
      handleAgentPermissionRequest: (
        sessionId: SessionId,
        requestId: string,
        request: RequestPermissionRequest
      ) => Promise<unknown>;
    };

    injectActivePresence(handler, sessionId);
    const permissionPromise = host.handleAgentPermissionRequest(sessionId, 'req1', request);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Simulate the outcome being written to LoroDoc by the Web client
    // Find the tool_call entry and add the outcome
    history = history.map((entry) => {
      const e = entry as { items?: unknown[] };
      if (e.items) {
        return {
          ...e,
          items: e.items.map((item) => {
            const i = item as { type?: string; permissionRequest?: { requestId?: string } };
            if (i.type === 'tool_call' && i.permissionRequest?.requestId === 'req1') {
              return {
                ...i,
                permissionRequest: {
                  ...i.permissionRequest,
                  outcome: { outcome: 'cancelled' },
                },
              };
            }
            return item;
          }),
        };
      }
      return entry;
    });

    // Trigger the subscription callbacks to simulate LoroDoc change detection
    for (const cb of subscriptionCallbacks) {
      cb();
    }

    await permissionPromise;

    // The durable "waiting on you" marker rides the same meta write as the
    // status, so needs-you survives the heartbeat repairing status to idle.
    expect(sessionDoc.setStatus).toHaveBeenNthCalledWith(
      1,
      SessionStatusFactory.requestPermission(),
      expect.objectContaining({ awaitingUserSince: expect.any(Number) })
    );
    expect(sessionDoc.setStatus).toHaveBeenLastCalledWith(SessionStatusFactory.running());
    expect(notifyPermissionRequested).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        userId: 'active-user',
        requestId: 'req1',
        toolCallId: 'tc1',
      })
    );
    expect(syncLiveActivitySummary).toHaveBeenCalledWith(
      expect.not.objectContaining({
        permissionAlert: expect.anything(),
      })
    );
    expect(recordPermissionRequested).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        sessionTitle: 'My Session',
        workspaceSlug: 'ws-slug',
        userId: 'active-user',
        requestId: 'req1',
        toolCallId: 'tc1',
        toolTitle: 'Read file',
        toolKind: 'read',
      })
    );
    expect(resolvePermissionRequested).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        userId: 'active-user',
        requestId: 'req1',
        toolCallId: 'tc1',
      })
    );
  });

  it('uses the AskUserQuestion title for question request notifications', async () => {
    const logger = createSilentLogger();

    const sessionId = 's-question' as SessionId;
    const workspaceId = 'ws-1' as WorkspaceId;
    const subscriptionCallbacks: Array<() => void> = [];

    let history: unknown[] = [
      {
        id: 'u-1',
        role: 'user',
        timestamp: new Date().toISOString(),
        read: true,
        userId: 'active-user',
        items: [{ type: 'text', text: 'hello' }],
        fileDiff: [],
        finished: true,
      },
      {
        id: 'turn-1',
        role: 'assistant',
        timestamp: new Date().toISOString(),
        read: undefined,
        userId: undefined,
        items: [],
        fileDiff: [],
      },
    ];
    const sessionDoc = withHistoryPort({
      updateHistory: vi.fn(async (updater: (prev: unknown[]) => unknown[]) => {
        history = updater(history);
      }),
      waitUntilSynced: vi.fn(async () => true),
      setLastMessageAt: vi.fn(async () => {}),
      setStatus: vi.fn(async () => {}),
      getMetaState: vi.fn(async () => ({
        title: 'My Session',
        userId: 'meta-user',
        cliType: 'claude',
      })),
      getHistory: vi.fn(() => history),
      mirror: {
        subscribe: vi.fn((callback: () => void) => {
          subscriptionCallbacks.push(callback);
          return () => {
            const idx = subscriptionCallbacks.indexOf(callback);
            if (idx >= 0) subscriptionCallbacks.splice(idx, 1);
          };
        }),
        getState: () => ({ history }),
      },
    });
    withSessionData(sessionDoc);

    const workspaceDocument = {
      sessions: new Map<SessionId, unknown>(),
      repo: {
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        getDocMeta: vi.fn(async () => ({ meta: { needToArchiveSessions: {} } })),
      },
      getOrCreateSessionDoc: vi.fn(async () => sessionDoc),
      isTransportConnected: vi.fn(() => true),
      publishSessionPresence: vi.fn(),
      clearSessionPresence: vi.fn(),
    };

    const sessionManager = {
      on: vi.fn(),
      setRequestPermissionHandler: vi.fn(),
      hasSession: vi.fn(() => false),
      terminateSession: vi.fn(),
      archiveSession: vi.fn(),
      cleanUp: vi.fn(),
      setSessionError: vi.fn(),
    };
    const notifyPermissionRequested = vi.fn(async () => {});
    const recordPermissionRequested = vi.fn(async () => {});
    const resolvePermissionRequested = vi.fn(async () => {});

    const handler = new MessageHandler(
      sessionManager as unknown as SessionManager,
      workspaceDocument as unknown as LoroDocumentManager,
      logger,
      {
        token: 't',
        workspaceId,
        workspaceSlug: 'ws-slug',
        userId: 'device-owner',
        machineId: 'm-1',
        machineName: 'machine',
        cliVersion: '0.0.0',
        cloudPort: createTestCloudPort({
          notifications: createNotificationPort({
            notifyPermissionRequested,
            recordPermissionRequested,
            resolvePermissionRequested,
          }),
        }),
      }
    );

    const request: RequestPermissionRequest = {
      sessionId,
      options: [
        { optionId: 'answer', name: 'Submit answers', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
      ],
      toolCall: {
        toolCallId: 'tc-question',
        title: 'AskUserQuestion',
        status: 'in_progress',
        kind: 'think',
      },
      _meta: {
        claudeCode: {
          requestType: 'askUserQuestion',
          askUserQuestion: {
            version: 1,
            allowCustomAnswer: true,
            questions: [
              {
                question: 'Which database should we use?',
                header: 'Database',
                options: [{ label: 'Postgres', description: 'Use PostgreSQL' }],
                multiSelect: false,
              },
            ],
          },
        },
      },
    } as RequestPermissionRequest;

    const host = handler as unknown as {
      handleAgentPermissionRequest: (
        sessionId: SessionId,
        requestId: string,
        request: RequestPermissionRequest
      ) => Promise<unknown>;
    };

    const permissionPromise = host.handleAgentPermissionRequest(sessionId, 'req-question', request);
    await new Promise((resolve) => setTimeout(resolve, 0));

    history = history.map((entry) => {
      const e = entry as { items?: unknown[] };
      if (!e.items) return entry;
      return {
        ...e,
        items: e.items.map((item) => {
          const i = item as { type?: string; permissionRequest?: { requestId?: string } };
          if (i.type === 'tool_call' && i.permissionRequest?.requestId === 'req-question') {
            return {
              ...i,
              permissionRequest: {
                ...i.permissionRequest,
                outcome: { outcome: 'cancelled' },
              },
            };
          }
          return item;
        }),
      };
    });

    for (const cb of subscriptionCallbacks) {
      cb();
    }

    await permissionPromise;

    // The durable "waiting on you" marker rides the same meta write as the
    // status, so needs-you survives the heartbeat repairing status to idle.
    expect(sessionDoc.setStatus).toHaveBeenNthCalledWith(
      1,
      SessionStatusFactory.requestPermission(),
      expect.objectContaining({ awaitingUserSince: expect.any(Number) })
    );
    expect(notifyPermissionRequested).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        sessionTitle: 'My Session',
        requestId: 'req-question',
        toolCallId: 'tc-question',
        toolTitle: 'Which database should we use?',
        requestKind: 'ask_user_question',
      })
    );
    expect(recordPermissionRequested).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        requestId: 'req-question',
        toolCallId: 'tc-question',
      })
    );
    expect(resolvePermissionRequested).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        requestId: 'req-question',
        toolCallId: 'tc-question',
      })
    );
  });

  it('does not restore running when session already transitioned to idle', async () => {
    const logger = createSilentLogger();

    const sessionId = 's-2' as SessionId;
    const workspaceId = 'ws-1' as WorkspaceId;
    const subscriptionCallbacks: Array<() => void> = [];

    let history: unknown[] = [
      {
        id: 'u-1',
        role: 'user',
        timestamp: new Date().toISOString(),
        read: true,
        userId: 'active-user',
        items: [{ type: 'text', text: 'hello' }],
        fileDiff: [],
        finished: true,
      },
      {
        id: 'turn-1',
        role: 'assistant',
        timestamp: new Date().toISOString(),
        read: undefined,
        userId: undefined,
        items: [],
        fileDiff: [],
      },
    ];

    const sessionDoc = withHistoryPort({
      currentStatus: SessionStatusFactory.requestPermission(),
      updateHistory: vi.fn(async (updater: (prev: unknown[]) => unknown[]) => {
        history = updater(history);
      }),
      waitUntilSynced: vi.fn(async () => true),
      setLastMessageAt: vi.fn(async () => {}),
      setStatus: vi.fn(async function (this: { currentStatus: unknown }, status: unknown) {
        this.currentStatus = status;
      }),
      getStatus: vi.fn(async function (this: { currentStatus: unknown }) {
        return this.currentStatus;
      }),
      getMetaState: vi.fn(async () => ({
        title: 'My Session',
        userId: 'meta-user',
        cliType: 'claude',
      })),
      getHistory: vi.fn(() => history),
      mirror: {
        subscribe: vi.fn((callback: () => void) => {
          subscriptionCallbacks.push(callback);
          return () => {
            const idx = subscriptionCallbacks.indexOf(callback);
            if (idx >= 0) subscriptionCallbacks.splice(idx, 1);
          };
        }),
        getState: () => ({ history }),
      },
    });
    withSessionData(sessionDoc);

    const workspaceDocument = {
      sessions: new Map<SessionId, unknown>(),
      repo: {
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        getDocMeta: vi.fn(async () => ({ meta: { needToArchiveSessions: {} } })),
      },
      getOrCreateSessionDoc: vi.fn(async () => sessionDoc),
      isTransportConnected: vi.fn(() => true),
      publishSessionPresence: vi.fn(),
      clearSessionPresence: vi.fn(),
    };

    const sessionManager = {
      on: vi.fn(),
      setRequestPermissionHandler: vi.fn(),
      hasSession: vi.fn(() => false),
      terminateSession: vi.fn(),
      archiveSession: vi.fn(),
      cleanUp: vi.fn(),
      setSessionError: vi.fn(),
    };

    const handler = new MessageHandler(
      sessionManager as unknown as SessionManager,
      workspaceDocument as unknown as LoroDocumentManager,
      logger,
      {
        token: 't',
        workspaceId,
        workspaceSlug: 'ws-slug',
        userId: 'device-owner',
        machineId: 'm-1',
        machineName: 'machine',
        cliVersion: '0.0.0',
        cloudPort: createTestCloudPort(),
      }
    );

    const request: RequestPermissionRequest = {
      sessionId,
      options: [{ kind: 'allow_once', name: 'Allow once', optionId: 'opt1' }],
      toolCall: { toolCallId: 'tc1', title: 'Read file', status: 'in_progress', kind: 'read' },
    };

    const host = handler as unknown as {
      handleAgentPermissionRequest: (
        sessionId: SessionId,
        requestId: string,
        request: RequestPermissionRequest
      ) => Promise<unknown>;
    };

    injectActivePresence(handler, sessionId);
    const permissionPromise = host.handleAgentPermissionRequest(sessionId, 'req1', request);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Simulate external transition to idle before permission outcome arrives.
    sessionDoc.currentStatus = SessionStatusFactory.idle();

    history = history.map((entry) => {
      const e = entry as { items?: unknown[] };
      if (e.items) {
        return {
          ...e,
          items: e.items.map((item) => {
            const i = item as { type?: string; permissionRequest?: { requestId?: string } };
            if (i.type === 'tool_call' && i.permissionRequest?.requestId === 'req1') {
              return {
                ...i,
                permissionRequest: {
                  ...i.permissionRequest,
                  outcome: { outcome: 'cancelled' },
                },
              };
            }
            return item;
          }),
        };
      }
      return entry;
    });

    for (const cb of subscriptionCallbacks) {
      cb();
    }

    await permissionPromise;

    expect(sessionDoc.getStatus).toHaveBeenCalled();
    expect(sessionDoc.setStatus).not.toHaveBeenCalledWith(SessionStatusFactory.running());
  });

  it('cancels permission request instead of waiting when it cannot be persisted', async () => {
    const logger = createSilentLogger();

    const sessionId = 's-3' as SessionId;
    const workspaceId = 'ws-1' as WorkspaceId;

    let history: unknown[] = [
      {
        id: 'u-1',
        role: 'user',
        timestamp: new Date().toISOString(),
        read: true,
        userId: 'active-user',
        items: [{ type: 'text', text: 'hello' }],
        fileDiff: [],
        finished: true,
      },
    ];

    const sessionDoc = withHistoryPort({
      updateHistory: vi.fn(async (updater: (prev: unknown[]) => unknown[]) => {
        history = updater(history);
      }),
      waitUntilSynced: vi.fn(async () => true),
      setLastMessageAt: vi.fn(async () => {}),
      setStatus: vi.fn(async () => {}),
      getMetaState: vi.fn(async () => ({
        title: 'My Session',
        userId: 'meta-user',
        cliType: 'claude',
      })),
      getHistory: vi.fn(() => history),
      mirror: {
        subscribe: vi.fn(() => () => {}),
        getState: () => ({ history }),
      },
    });
    withSessionData(sessionDoc);

    const workspaceDocument = {
      sessions: new Map<SessionId, unknown>(),
      repo: {
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        getDocMeta: vi.fn(async () => ({ meta: { needToArchiveSessions: {} } })),
      },
      getOrCreateSessionDoc: vi.fn(async () => sessionDoc),
      isTransportConnected: vi.fn(() => true),
    };

    const sessionManager = {
      on: vi.fn(),
      setRequestPermissionHandler: vi.fn(),
      hasSession: vi.fn(() => false),
      terminateSession: vi.fn(),
      archiveSession: vi.fn(),
      cleanUp: vi.fn(),
      setSessionError: vi.fn(),
    };
    const notifyPermissionRequested = vi.fn(async () => {});

    const handler = new MessageHandler(
      sessionManager as unknown as SessionManager,
      workspaceDocument as unknown as LoroDocumentManager,
      logger,
      {
        token: 't',
        workspaceId,
        workspaceSlug: 'ws-slug',
        userId: 'device-owner',
        machineId: 'm-1',
        machineName: 'machine',
        cliVersion: '0.0.0',
        cloudPort: createTestCloudPort({
          notifications: createNotificationPort({ notifyPermissionRequested }),
        }),
      }
    );

    const request: RequestPermissionRequest = {
      sessionId,
      options: [{ kind: 'allow_once', name: 'Allow once', optionId: 'opt1' }],
      toolCall: { toolCallId: 'tc1', title: 'Read file', status: 'in_progress', kind: 'read' },
    };

    const host = handler as unknown as {
      handleAgentPermissionRequest: (
        sessionId: SessionId,
        requestId: string,
        request: RequestPermissionRequest
      ) => Promise<unknown>;
    };

    await expect(host.handleAgentPermissionRequest(sessionId, 'req1', request)).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(sessionDoc.setStatus).not.toHaveBeenCalled();
    expect(notifyPermissionRequested).not.toHaveBeenCalled();
    expect(sessionDoc.mirror.subscribe).not.toHaveBeenCalled();
  });
});

describe('MessageHandler Live Activity summary sync', () => {
  it('keeps presence-backed long-running tasks active past heartbeat TTL while respecting durable idle and APNs item bounds', async () => {
    const now = getServerNow();
    const longRunningId = 's-long' as SessionId;
    const finishedId = 's-done' as SessionId;
    const extraIds = ['s-extra-1', 's-extra-2', 's-extra-3', 's-extra-4'] as SessionId[];

    const makeDoc = (meta: Record<string, unknown>) => ({
      getMetaState: vi.fn(async () => meta),
    });

    const sessions = new Map<SessionId, unknown>([
      [
        longRunningId,
        makeDoc({
          id: longRunningId,
          userId: 'u-1',
          cliType: 'builtin',
          agentType: 'codex',
          title: 'Long running task',
          createdAt: new Date(now - 600_000).toISOString(),
          status: SessionStatusFactory.running(),
          lastRunningSeen: now - 600_000,
        }),
      ],
      [
        finishedId,
        makeDoc({
          id: finishedId,
          userId: 'u-1',
          cliType: 'builtin',
          agentType: 'claude',
          title: 'Just finished task',
          createdAt: new Date(now - 120_000).toISOString(),
          lastMessageAt: now,
          status: SessionStatusFactory.idle(),
          lastRunningSeen: now - 10_000,
        }),
      ],
      ...extraIds.map((id, idx) => [
        id,
        makeDoc({
          id,
          userId: 'u-1',
          cliType: 'builtin',
          agentType: 'codex',
          title: `中文超长会话标题-${idx}-${'测'.repeat(90)}`,
          createdAt: new Date(now - 30_000 - idx * 1000).toISOString(),
          lastMessageAt: now - idx * 1000,
          status: SessionStatusFactory.idle(),
        }),
      ]),
    ]);

    const workspaceDocument = {
      sessions,
      repo: {
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        getDocMeta: vi.fn(async () => ({ meta: { needToArchiveSessions: {} } })),
      },
      isTransportConnected: vi.fn(() => true),
      publishSessionPresence: vi.fn(),
      clearSessionPresence: vi.fn(),
      getPresenceStates: vi.fn((): LodyPresenceStateMap => ({
        [`session:${longRunningId}`]: {
          kind: 'session',
          sessionId: longRunningId,
          machineId: 'm-1' as never,
          status: SessionStatusFactory.running(),
          updatedAt: now,
        },
        [`session:${finishedId}`]: {
          kind: 'session',
          sessionId: finishedId,
          machineId: 'm-1' as never,
          status: SessionStatusFactory.running(),
          updatedAt: now,
        },
      })),
    };

    const syncLiveActivitySummary = vi.fn(async () => ({ sent: true as const, ended: false }));
    const handler = new MessageHandler(
      {
        on: vi.fn(),
        setRequestPermissionHandler: vi.fn(),
        hasSession: vi.fn(() => false),
      } as unknown as SessionManager,
      workspaceDocument as unknown as LoroDocumentManager,
      createSilentLogger(),
      {
        token: 't',
        workspaceId: 'ws-1' as WorkspaceId,
        workspaceSlug: 'ws-slug',
        userId: 'u-1',
        machineId: 'm-1',
        machineName: 'machine',
        cliVersion: '0.0.0',
        cloudPort: createTestCloudPort({
          notifications: createNotificationPort({ syncLiveActivitySummary }),
        }),
      }
    );

    injectActivePresence(handler, longRunningId);
    injectActivePresence(handler, finishedId);

    await (
      handler as unknown as { syncLiveActivitySummary: (userId: string) => Promise<unknown> }
    ).syncLiveActivitySummary('u-1');

    expect(syncLiveActivitySummary).toHaveBeenCalledTimes(1);
    const payload = syncLiveActivitySummary.mock.calls[0]?.[0] as {
      totalCount: number;
      statusCounts: { running: number; unread: number; permission: number; question: number };
      items: Array<{ id: string; status: string }>;
      updatedAt: number;
    };
    expect(payload.statusCounts).toEqual({ permission: 0, question: 0, running: 1, unread: 5 });
    expect(payload.totalCount).toBe(6);
    expect(payload.items[0]).toMatchObject({ id: longRunningId, status: 'running' });
    expect(payload.items.find((item) => item.id === finishedId)?.status).toBe('unread');
    expect(payload.items.length).toBeLessThanOrEqual(4);
    expect(
      Buffer.byteLength(
        JSON.stringify({
          totalCount: payload.totalCount,
          statusCounts: payload.statusCounts,
          items: payload.items,
          updatedAt: payload.updatedAt,
        }),
        'utf8'
      )
    ).toBeLessThanOrEqual(3200);
  });
});

function createFakeHoldTimers(initialMs = 1_000_000): {
  timers: TonboHoldTimers;
  advanceBy: (ms: number) => void;
} {
  let nowMs = initialMs;
  let nextId = 1;
  const scheduled = new Map<
    number,
    { id: number; runAt: number; intervalMs: number | null; callback: () => void }
  >();
  const timers: TonboHoldTimers = {
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      scheduled.set(id, { id, runAt: nowMs + Math.max(0, ms), intervalMs: null, callback: fn });
      return id as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: (handle) => {
      scheduled.delete(handle as unknown as number);
    },
    setInterval: (fn, ms) => {
      const id = nextId++;
      const intervalMs = Math.max(1, ms);
      scheduled.set(id, { id, runAt: nowMs + intervalMs, intervalMs, callback: fn });
      return id as unknown as ReturnType<typeof globalThis.setInterval>;
    },
    clearInterval: (handle) => {
      scheduled.delete(handle as unknown as number);
    },
  };
  const advanceBy = (ms: number) => {
    const targetMs = nowMs + ms;
    while (true) {
      let earliest: {
        id: number;
        runAt: number;
        intervalMs: number | null;
        callback: () => void;
      } | null = null;
      for (const timer of scheduled.values()) {
        if (timer.runAt <= targetMs && (!earliest || timer.runAt < earliest.runAt)) {
          earliest = timer;
        }
      }
      if (!earliest) {
        nowMs = targetMs;
        return;
      }
      nowMs = earliest.runAt;
      if (earliest.intervalMs !== null) {
        earliest.runAt += earliest.intervalMs;
      } else {
        scheduled.delete(earliest.id);
      }
      earliest.callback();
    }
  };
  return { timers, advanceBy };
}

describe('MessageHandler permission wait wake-hold lifecycle', () => {
  it('releases the turn wake hold while waiting for user permission and re-acquires it on approval', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-perm-hold-'));
    const socketPath = path.join(dir, 'hold.sock');
    const methods: string[] = [];
    const server = http.createServer((req, res) => {
      req.resume();
      methods.push(req.method ?? '');
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const { timers, advanceBy } = createFakeHoldTimers();
    const tonboHold = new TonboHoldManager({
      env: {
        LODY_TONBO_HOLD_SOCKET: socketPath,
        LODY_TONBO_HOLD_IDLE_MS: '300000',
      },
      timers,
      logger: createSilentLogger(),
    });

    const sessionId = 's-hold-1' as SessionId;
    const otherSessionId = 's-hold-2' as SessionId;
    const workspaceId = 'ws-1' as WorkspaceId;
    const subscriptionCallbacks: Array<() => void> = [];
    let history: Array<Record<string, unknown>> = [
      { id: 'u1', role: 'user', items: [{ type: 'text', text: 'run' }], timestamp: 't0' },
      { id: 'a1', role: 'assistant', userTurnId: 'u1', items: [], timestamp: 't1' },
    ];
    const sessionDoc = withHistoryPort({
      updateHistory: vi.fn(async (updater: (prev: typeof history) => typeof history) => {
        history = updater(history);
      }),
      waitUntilSynced: vi.fn(async () => true),
      setLastMessageAt: vi.fn(async () => {}),
      setStatus: vi.fn(async () => {}),
      getMetaState: vi.fn(async () => ({
        title: 'Hold Session',
        userId: 'u-1',
        cliType: 'claude',
      })),
      getHistory: vi.fn(() => history),
      mirror: {
        subscribe: vi.fn((callback: () => void) => {
          subscriptionCallbacks.push(callback);
          return () => {
            const idx = subscriptionCallbacks.indexOf(callback);
            if (idx >= 0) subscriptionCallbacks.splice(idx, 1);
          };
        }),
        getState: () => ({ history }),
      },
    });
    withSessionData(sessionDoc);

    const handler = new MessageHandler(
      {
        on: vi.fn(),
        setRequestPermissionHandler: vi.fn(),
        hasSession: vi.fn(() => false),
        terminateSession: vi.fn(),
        archiveSession: vi.fn(),
        cleanUp: vi.fn(),
        setSessionError: vi.fn(),
      } as unknown as SessionManager,
      {
        sessions: new Map<SessionId, unknown>(),
        repo: {
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
          getDocMeta: vi.fn(async () => ({ meta: { needToArchiveSessions: {} } })),
        },
        getOrCreateSessionDoc: vi.fn(async () => sessionDoc),
        isTransportConnected: vi.fn(() => true),
        publishSessionPresence: vi.fn(),
        clearSessionPresence: vi.fn(),
        getPresenceStates: vi.fn(() => ({})),
      } as unknown as LoroDocumentManager,
      createSilentLogger(),
      {
        token: 't',
        workspaceId,
        userId: 'u-1',
        machineId: 'm-1',
        machineName: 'cloud-box',
        cliVersion: '0.0.0',
        tonboHold,
        cloudPort: createTestCloudPort(),
      }
    );

    try {
      const internals = handler as unknown as {
        executionService: {
          registerTurnRuntime: (options: {
            sessionId: SessionId;
            turnId: string;
            userTurnId?: string;
          }) => { handle: { advanceTurn: (nextTurnId: string) => unknown } } | undefined;
          releaseTurnRuntime: (runtime: unknown) => void;
          capturePermissionWaitHandle: (sessionId: SessionId) => {
            isCurrentTurn: () => boolean;
            beginPermissionWait: (requestId: string) => void;
            endPermissionWait: (requestId: string) => void;
          } | null;
        };
        handleAgentPermissionRequest: (
          sessionId: SessionId,
          requestId: string,
          request: RequestPermissionRequest
        ) => Promise<unknown>;
      };

      const runtime1 = internals.executionService.registerTurnRuntime({
        sessionId,
        turnId: 'turn-1',
        userTurnId: 'u1',
      })!;
      Effect.runSync(runtime1.handle.advanceTurn('turn-1-steered') as Effect.Effect<boolean>);
      await tonboHold.flush();
      expect(methods).toEqual(['PUT']);

      advanceBy(360_000);
      await tonboHold.flush();
      expect(methods.every((m) => m === 'PUT')).toBe(true);
      const putsBeforeWait = methods.length;

      injectActivePresence(handler, sessionId);
      const permissionPromise = internals.handleAgentPermissionRequest(sessionId, 'req-hold-1', {
        sessionId,
        options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }],
        toolCall: {
          toolCallId: 'tc-1',
          title: 'Run shell',
          status: 'in_progress',
          kind: 'execute',
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      advanceBy(300_000);
      await tonboHold.flush();
      expect(methods.at(-1)).toBe('DELETE');
      const countAtSleep = methods.length;
      expect(countAtSleep).toBeGreaterThan(putsBeforeWait);

      history = history.map((entry) => {
        const items = entry.items as Array<Record<string, unknown>> | undefined;
        if (!items) return entry;
        return {
          ...entry,
          items: items.map((item) => {
            const req = item.permissionRequest as Record<string, unknown> | undefined;
            if (item.type === 'tool_call' && req?.requestId === 'req-hold-1') {
              return {
                ...item,
                permissionRequest: {
                  ...req,
                  outcome: { outcome: 'selected', optionId: 'allow' },
                },
              };
            }
            return item;
          }),
        };
      });
      for (const cb of subscriptionCallbacks) cb();
      await permissionPromise;
      await tonboHold.flush();
      expect(methods.slice(countAtSleep)).toEqual(['PUT']);

      const runtime2 = internals.executionService.registerTurnRuntime({
        sessionId: otherSessionId,
        turnId: 'turn-2',
      })!;
      const holdHandle1 = internals.executionService.capturePermissionWaitHandle(sessionId)!;
      holdHandle1.beginPermissionWait('req-hold-2');
      holdHandle1.beginPermissionWait('req-hold-2');
      advanceBy(360_000);
      await tonboHold.flush();
      expect(methods.slice(countAtSleep).every((m) => m === 'PUT')).toBe(true);

      internals.executionService.releaseTurnRuntime(runtime1);
      const runtime1Successor = internals.executionService.registerTurnRuntime({
        sessionId,
        turnId: 'turn-1-successor',
        userTurnId: 'u1',
      })!;
      expect(holdHandle1.isCurrentTurn()).toBe(false);
      holdHandle1.beginPermissionWait('req-stale');
      holdHandle1.endPermissionWait('req-hold-2');
      holdHandle1.endPermissionWait('req-stale');

      internals.executionService.releaseTurnRuntime(runtime2);
      advanceBy(360_000);
      await tonboHold.flush();
      expect(methods.slice(countAtSleep).every((m) => m === 'PUT')).toBe(true);

      internals.executionService.releaseTurnRuntime(runtime1Successor);
      advanceBy(300_000);
      await tonboHold.flush();
      expect(methods.at(-1)).toBe('DELETE');
    } finally {
      await handler.cleanup();
      await tonboHold.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cancels stale permission request without releasing successor turn hold when owner turn changes during history drain', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-perm-race-'));
    const socketPath = path.join(dir, 'hold.sock');
    const methods: string[] = [];
    const server = http.createServer((req, res) => {
      req.resume();
      methods.push(req.method ?? '');
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const { timers, advanceBy } = createFakeHoldTimers();
    const tonboHold = new TonboHoldManager({
      env: { LODY_TONBO_HOLD_SOCKET: socketPath, LODY_TONBO_HOLD_IDLE_MS: '300000' },
      timers,
      logger: createSilentLogger(),
    });

    const sessionId = 's-race' as SessionId;
    let releaseHistoryUpdate!: () => void;
    const historyUpdateGate = new Promise<void>((resolve) => {
      releaseHistoryUpdate = resolve;
    });
    let history: Array<Record<string, unknown>> = [
      { id: 'u1', role: 'user', items: [{ type: 'text', text: 'run' }], timestamp: 't0' },
      { id: 'a1', role: 'assistant', userTurnId: 'u1', items: [], timestamp: 't1' },
    ];
    const sessionDoc = withHistoryPort({
      updateHistory: vi.fn(async (updater: (prev: typeof history) => typeof history) => {
        await historyUpdateGate;
        history = updater(history);
      }),
      waitUntilSynced: vi.fn(async () => true),
      setLastMessageAt: vi.fn(async () => {}),
      setStatus: vi.fn(async () => {}),
      getMetaState: vi.fn(async () => ({
        title: 'Race Session',
        userId: 'u-1',
        cliType: 'claude',
      })),
      getHistory: vi.fn(() => history),
      mirror: {
        subscribe: vi.fn(() => () => {}),
        getState: () => ({ history }),
      },
    });
    withSessionData(sessionDoc);

    const handler = new MessageHandler(
      {
        on: vi.fn(),
        setRequestPermissionHandler: vi.fn(),
        hasSession: vi.fn(() => false),
        terminateSession: vi.fn(),
        archiveSession: vi.fn(),
        cleanUp: vi.fn(),
        setSessionError: vi.fn(),
      } as unknown as SessionManager,
      {
        sessions: new Map<SessionId, unknown>(),
        repo: {
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
          getDocMeta: vi.fn(async () => ({ meta: { needToArchiveSessions: {} } })),
        },
        getOrCreateSessionDoc: vi.fn(async () => sessionDoc),
        isTransportConnected: vi.fn(() => true),
        publishSessionPresence: vi.fn(),
        clearSessionPresence: vi.fn(),
        getPresenceStates: vi.fn(() => ({})),
      } as unknown as LoroDocumentManager,
      createSilentLogger(),
      {
        token: 't',
        workspaceId: 'ws-1' as WorkspaceId,
        userId: 'u-1',
        machineId: 'm-1',
        machineName: 'cloud-box',
        cliVersion: '0.0.0',
        tonboHold,
        cloudPort: createTestCloudPort(),
      }
    );

    try {
      const internals = handler as unknown as {
        executionService: {
          registerTurnRuntime: (options: {
            sessionId: SessionId;
            turnId: string;
            userTurnId?: string;
          }) => unknown;
          releaseTurnRuntime: (runtime: unknown) => void;
        };
        handleAgentPermissionRequest: (
          sessionId: SessionId,
          requestId: string,
          request: RequestPermissionRequest
        ) => Promise<unknown>;
      };

      const turnA = internals.executionService.registerTurnRuntime({
        sessionId,
        turnId: 'turn-A',
        userTurnId: 'u1',
      });
      await tonboHold.flush();
      expect(methods).toEqual(['PUT']);

      const permPromise = internals.handleAgentPermissionRequest(sessionId, 'req-turn-A', {
        sessionId,
        options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }],
        toolCall: { toolCallId: 'tc-1', title: 'Run', status: 'in_progress', kind: 'execute' },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      internals.executionService.releaseTurnRuntime(turnA);
      const turnB = internals.executionService.registerTurnRuntime({
        sessionId,
        turnId: 'turn-B',
        userTurnId: 'u2',
      });
      releaseHistoryUpdate();

      await expect(permPromise).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
      advanceBy(360_000);
      await tonboHold.flush();
      expect(methods.every((m) => m === 'PUT')).toBe(true);

      internals.executionService.releaseTurnRuntime(turnB);
      advanceBy(300_000);
      await tonboHold.flush();
      expect(methods.at(-1)).toBe('DELETE');
    } finally {
      await handler.cleanup();
      await tonboHold.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('attaches and resolves a background continuation permission request on a finalized assistant entry instead of auto-cancelling', async () => {
    const sessionId = 's-bg-continuation' as SessionId;
    let currentStatus: SessionStatus = SessionStatusFactory.idle();
    const listeners = new Set<() => void>();
    const notifyListeners = () => {
      for (const listener of listeners) listener();
    };
    let history: Array<Record<string, unknown>> = [
      { id: 'u1', role: 'user', items: [{ type: 'text', text: 'run bg' }], timestamp: 't0' },
      {
        id: 'a1',
        role: 'assistant',
        userTurnId: 'u1',
        finished: true,
        endedAt: 1000,
        items: [{ type: 'tool_call', toolCallId: 'tc-bg', title: 'Bash', status: 'pending' }],
        timestamp: 't1',
      },
    ];
    const clearAwaitingUser = vi.fn(async () => {});
    const setStatus = vi.fn(async (next: SessionStatus) => {
      currentStatus = next;
    });
    const sessionDoc = withHistoryPort({
      updateHistory: vi.fn(async (updater: (prev: typeof history) => typeof history) => {
        history = updater(history);
        notifyListeners();
      }),
      waitUntilSynced: vi.fn(async () => true),
      setLastMessageAt: vi.fn(async () => {}),
      setStatus,
      getStatus: vi.fn(async () => currentStatus),
      clearAwaitingUser,
      getMetaState: vi.fn(async () => ({
        title: 'BG Continuation Session',
        userId: 'u-1',
        cliType: 'claude',
      })),
      getHistory: vi.fn(() => history),
      mirror: {
        subscribe: vi.fn((cb: () => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        }),
        getState: () => ({ history }),
      },
    });

    const publishedPresence: Array<SessionStatus | null> = [];
    const handler = new MessageHandler(
      {
        on: vi.fn(),
        setRequestPermissionHandler: vi.fn(),
        hasSession: vi.fn(() => false),
        terminateSession: vi.fn(),
        archiveSession: vi.fn(),
        cleanUp: vi.fn(),
        setSessionError: vi.fn(),
      } as unknown as SessionManager,
      {
        sessions: new Map<SessionId, unknown>(),
        repo: {
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
          getDocMeta: vi.fn(async () => ({ meta: { needToArchiveSessions: {} } })),
        },
        getOrCreateSessionDoc: vi.fn(async () => sessionDoc),
        isTransportConnected: vi.fn(() => true),
        publishSessionPresence: vi.fn(
          (_sid: SessionId, _machineId: string, status: SessionStatus) => {
            publishedPresence.push(status);
          }
        ),
        clearSessionPresence: vi.fn(() => {
          publishedPresence.push(null);
        }),
        getPresenceStates: vi.fn(() => ({})),
      } as unknown as LoroDocumentManager,
      createSilentLogger(),
      {
        token: 't',
        workspaceId: 'ws-1' as WorkspaceId,
        userId: 'u-1',
        machineId: 'm-1',
        machineName: 'mac-box',
        cliVersion: '0.0.0',
        cloudPort: createTestCloudPort(),
      }
    );

    try {
      const internals = handler as unknown as {
        store: {
          rememberFinalizedTurnForLateACPUpdates: (
            sid: SessionId,
            target: {
              kind: 'assistant_entry';
              assistantEntryId: string;
              turnId: string;
              turnEpoch: number;
              source: 'active_turn' | 'finalized_turn';
            }
          ) => void;
        };
        pendingPermissionRequests: Map<SessionId, Set<string>>;
        handleAgentPermissionRequest: (
          sid: SessionId,
          requestId: string,
          request: RequestPermissionRequest,
          model?: unknown,
          agentClient?: unknown,
          signal?: AbortSignal
        ) => Promise<unknown>;
      };

      internals.store.rememberFinalizedTurnForLateACPUpdates(sessionId, {
        kind: 'assistant_entry',
        assistantEntryId: 'a1',
        turnId: 'a1',
        turnEpoch: 1,
        source: 'finalized_turn',
      });

      const permPromise = internals.handleAgentPermissionRequest(sessionId, 'req-bg', {
        sessionId,
        options: [{ kind: 'allow_once', name: 'Allow once', optionId: 'allow' }],
        toolCall: { toolCallId: 'tc-bg', title: 'Bash', status: 'pending', kind: 'execute' },
      });

      await vi.waitFor(() => {
        expect(internals.pendingPermissionRequests.has(sessionId)).toBe(true);
      });
      expect(currentStatus).toEqual(SessionStatusFactory.requestPermission());
      expect(publishedPresence).toContainEqual(SessionStatusFactory.requestPermission());
      expect((history[1] as { items: Array<Record<string, unknown>> }).items[0]).toMatchObject({
        type: 'tool_call',
        toolCallId: 'tc-bg',
        permissionRequest: { requestId: 'req-bg' },
      });

      // Simulate user approving the permission card in history.
      await sessionDoc.sessionData.commands.respondPermission('req-bg', {
        outcome: 'selected',
        optionId: 'allow',
      });
      notifyListeners();

      await expect(permPromise).resolves.toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      });
      expect(internals.pendingPermissionRequests.has(sessionId)).toBe(false);
      expect(clearAwaitingUser).toHaveBeenCalledTimes(1);
      expect(currentStatus).toEqual(SessionStatusFactory.idle());
      expect(publishedPresence.at(-1)).toBeNull();
    } finally {
      await handler.cleanup();
    }
  });

  it('persists cancellation and clears out-of-turn permission state when the agent aborts the permission signal', async () => {
    const sessionId = 's-bg-abort' as SessionId;
    let currentStatus: SessionStatus = SessionStatusFactory.idle();
    let history: Array<Record<string, unknown>> = [
      { id: 'u1', role: 'user', items: [{ type: 'text', text: 'run bg' }], timestamp: 't0' },
      {
        id: 'a1',
        role: 'assistant',
        userTurnId: 'u1',
        finished: true,
        endedAt: 1000,
        items: [{ type: 'tool_call', toolCallId: 'tc-abort', title: 'Bash', status: 'pending' }],
        timestamp: 't1',
      },
    ];
    const sessionDoc = withHistoryPort({
      updateHistory: vi.fn(async (updater: (prev: typeof history) => typeof history) => {
        history = updater(history);
      }),
      waitUntilSynced: vi.fn(async () => true),
      setLastMessageAt: vi.fn(async () => {}),
      setStatus: vi.fn(async (next: SessionStatus) => {
        currentStatus = next;
      }),
      getStatus: vi.fn(async () => currentStatus),
      clearAwaitingUser: vi.fn(async () => {}),
      getMetaState: vi.fn(async () => ({
        title: 'BG Abort Session',
        userId: 'u-1',
        cliType: 'claude',
      })),
      getHistory: vi.fn(() => history),
      mirror: {
        subscribe: vi.fn(() => () => {}),
        getState: () => ({ history }),
      },
    });

    const handler = new MessageHandler(
      {
        on: vi.fn(),
        setRequestPermissionHandler: vi.fn(),
        hasSession: vi.fn(() => false),
        terminateSession: vi.fn(),
        archiveSession: vi.fn(),
        cleanUp: vi.fn(),
        setSessionError: vi.fn(),
      } as unknown as SessionManager,
      {
        sessions: new Map<SessionId, unknown>(),
        repo: {
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
          getDocMeta: vi.fn(async () => ({ meta: { needToArchiveSessions: {} } })),
        },
        getOrCreateSessionDoc: vi.fn(async () => sessionDoc),
        isTransportConnected: vi.fn(() => true),
        publishSessionPresence: vi.fn(),
        clearSessionPresence: vi.fn(),
        getPresenceStates: vi.fn(() => ({})),
      } as unknown as LoroDocumentManager,
      createSilentLogger(),
      {
        token: 't',
        workspaceId: 'ws-1' as WorkspaceId,
        userId: 'u-1',
        machineId: 'm-1',
        machineName: 'mac-box',
        cliVersion: '0.0.0',
        cloudPort: createTestCloudPort(),
      }
    );

    try {
      const internals = handler as unknown as {
        store: {
          rememberFinalizedTurnForLateACPUpdates: (
            sid: SessionId,
            target: {
              kind: 'assistant_entry';
              assistantEntryId: string;
              turnId: string;
              turnEpoch: number;
              source: 'active_turn' | 'finalized_turn';
            }
          ) => void;
        };
        pendingPermissionRequests: Map<SessionId, Set<string>>;
        handleAgentPermissionRequest: (
          sid: SessionId,
          requestId: string,
          request: RequestPermissionRequest,
          model?: unknown,
          agentClient?: unknown,
          signal?: AbortSignal
        ) => Promise<unknown>;
      };

      internals.store.rememberFinalizedTurnForLateACPUpdates(sessionId, {
        kind: 'assistant_entry',
        assistantEntryId: 'a1',
        turnId: 'a1',
        turnEpoch: 1,
        source: 'finalized_turn',
      });

      const controller = new AbortController();
      const permPromise = internals.handleAgentPermissionRequest(
        sessionId,
        'req-abort',
        {
          sessionId,
          options: [{ kind: 'allow_once', name: 'Allow once', optionId: 'allow' }],
          toolCall: { toolCallId: 'tc-abort', title: 'Bash', status: 'pending', kind: 'execute' },
        },
        undefined,
        undefined,
        controller.signal
      );

      await vi.waitFor(() => {
        expect(internals.pendingPermissionRequests.has(sessionId)).toBe(true);
      });
      controller.abort();

      await expect(permPromise).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
      expect(internals.pendingPermissionRequests.has(sessionId)).toBe(false);
      expect(currentStatus).toEqual(SessionStatusFactory.idle());
      expect((history[1] as { items: Array<Record<string, unknown>> }).items[0]).toMatchObject({
        type: 'tool_call',
        toolCallId: 'tc-abort',
        permissionRequest: {
          requestId: 'req-abort',
          outcome: { outcome: 'cancelled' },
        },
      });
    } finally {
      await handler.cleanup();
    }
  });
});
