// @vitest-environment jsdom
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSessionRoomId, type SessionId, type SessionMeta, type WorkspaceId } from '@lody/shared';
import { sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { usePermissionResponse } from '../src/hooks/use-permission-response';
import {
  usePendingInteractions,
  type InteractionQueue,
} from '../src/components/sessions/use-pending-interactions';
import { setCanonicalWorkspaceTransportProvider } from '../src/providers/canonical-app-server-registry';
import { createAskUserQuestionPermissionOutcome, type MachineId } from '@lody/shared';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  setCanonicalWorkspaceTransportProvider(null);
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

function mountHook(
  runtime: WorkspaceRuntime,
  historyBackend: SessionMeta['historyBackend'] = 'roost'
) {
  const store = createStore();
  store.set(runtimeAtom, runtime);
  store.set(sessionMetaCacheAtom, {
    [getSessionRoomId('s-1' as SessionId)]: {
      id: 's-1' as SessionId,
      ...(historyBackend !== undefined ? { historyBackend } : {}),
    } as SessionMeta,
  });
  let api!: ReturnType<typeof usePermissionResponse>;
  const Probe = () => {
    api = usePermissionResponse();
    return null;
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(createElement(Provider, { store }, createElement(Probe)));
  });
  return api;
}

describe('usePermissionResponse canonical transport', () => {
  it('resolves bindingToken from Query::Interactions and replies via interaction/respond', async () => {
    const respondSessionPermission = vi.fn();
    const respondInteraction = vi.fn(async () => ({
      requestId: 'req-1',
      outcome: 'accepted' as const,
    }));
    const closeWatch = vi.fn();

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        submit: async () => 'accepted',
        lookupReceipt: async () => 'unknown',
        stopTurn: async () => 'applied',
        stageAttachments: async () => {},
        cancelAttachmentStaging: async () => false,
        respondInteraction,
      }),
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async () => ({ close: vi.fn() }),
        watchSchedules: async () => ({ close: vi.fn() }),
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async (_sessionId, onEvent) => {
          onEvent({
            kind: 'snapshot',
            revision: 1,
            consistency: 'live',
            items: [
              {
                requestId: 'req-1',
                bindingToken: 'bt_live_token_1',
                options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
                requestedAtMs: 100,
                deadlineMs: null,
                contextComplete: true,
              },
            ],
          });
          return { close: closeWatch };
        },
        readSessionMeta: async () => null,
      }),
    });

    const api = mountHook({
      workspaceId: 'ws-perm-1' as WorkspaceId,
      writer: { respondSessionPermission },
    } as unknown as WorkspaceRuntime);

    await api.respondToPermission('s-1' as SessionId, 'req-1', {
      outcome: 'selected',
      optionId: 'allow_once',
    });

    expect(respondInteraction).toHaveBeenCalledWith({
      sessionId: 's-1',
      requestId: 'req-1',
      bindingToken: 'bt_live_token_1',
      answer: { kind: 'select', optionIds: ['allow_once'] },
    });
    expect(closeWatch).toHaveBeenCalledTimes(1);
    expect(respondSessionPermission).not.toHaveBeenCalled();
  });

  it('propagates non-unsupported canonical errors without falling back to writer', async () => {
    const respondSessionPermission = vi.fn();
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        submit: async () => 'accepted',
        lookupReceipt: async () => 'unknown',
        stopTurn: async () => 'applied',
        stageAttachments: async () => {},
        cancelAttachmentStaging: async () => false,
        respondInteraction: async () => {
          throw Object.assign(new Error('stale'), { code: 'stale' });
        },
      }),
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async () => ({ close: vi.fn() }),
        watchSchedules: async () => ({ close: vi.fn() }),
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async () => ({ close: vi.fn() }),
        readSessionMeta: async () => null,
      }),
    });

    const api = mountHook({
      workspaceId: 'ws-perm-2' as WorkspaceId,
      writer: { respondSessionPermission },
    } as unknown as WorkspaceRuntime);

    await expect(
      api.respondToPermission(
        's-1' as SessionId,
        'req-2',
        { outcome: 'cancelled' },
        { bindingToken: 'bt_given_2' }
      )
    ).rejects.toThrow('stale');
    expect(respondSessionPermission).not.toHaveBeenCalled();
  });

  it('falls back to writer only when canonical reports unsupported', async () => {
    const respondSessionPermission = vi.fn(async () => {});
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        submit: async () => 'accepted',
        lookupReceipt: async () => 'unknown',
        stopTurn: async () => 'applied',
        stageAttachments: async () => {},
        cancelAttachmentStaging: async () => false,
        respondInteraction: async () => {
          throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
        },
      }),
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async () => ({ close: vi.fn() }),
        watchSchedules: async () => ({ close: vi.fn() }),
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async () => ({ close: vi.fn() }),
        readSessionMeta: async () => null,
      }),
    });

    const api = mountHook({
      workspaceId: 'ws-perm-3' as WorkspaceId,
      writer: { respondSessionPermission },
    } as unknown as WorkspaceRuntime);

    await api.respondToPermission(
      's-1' as SessionId,
      'req-3',
      { outcome: 'cancelled' },
      { bindingToken: 'bt_given_3' }
    );
    expect(respondSessionPermission).toHaveBeenCalledTimes(1);
  });

  it('bypasses Roost-only canonical interaction transport for legacy loro sessions', async () => {
    const respondSessionPermission = vi.fn(async () => {});
    const respondInteraction = vi.fn(async () => {
      throw Object.assign(new Error('unauthorized'), { code: 'unauthorized' });
    });
    const watchInteractions = vi.fn(async () => {
      throw Object.assign(new Error('unauthorized'), { code: 'unauthorized' });
    });
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        submit: async () => 'accepted',
        lookupReceipt: async () => 'unknown',
        stopTurn: async () => 'applied',
        stageAttachments: async () => {},
        cancelAttachmentStaging: async () => false,
        respondInteraction,
      }),
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async () => ({ close: vi.fn() }),
        watchSchedules: async () => ({ close: vi.fn() }),
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions,
        readSessionMeta: async () => null,
      }),
    });

    const api = mountHook(
      {
        workspaceId: 'ws-perm-loro' as WorkspaceId,
        writer: { respondSessionPermission },
      } as unknown as WorkspaceRuntime,
      'loro'
    );

    await api.respondToPermission('s-1' as SessionId, 'req-loro', {
      outcome: 'selected',
      optionId: 'allow_once',
    });

    expect(watchInteractions).not.toHaveBeenCalled();
    expect(respondInteraction).not.toHaveBeenCalled();
    expect(respondSessionPermission).toHaveBeenCalledTimes(1);
  });

  it('forwards AskUserQuestion _meta on canonical reply and bypasses canonical for E2EE workspaces', async () => {
    const respondSessionPermission = vi.fn(async () => {});
    const respondInteraction = vi.fn(async () => ({
      requestId: 'req-ask',
      outcome: 'accepted' as const,
    }));
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        submit: async () => 'accepted',
        lookupReceipt: async () => 'unknown',
        stopTurn: async () => 'applied',
        stageAttachments: async () => {},
        cancelAttachmentStaging: async () => false,
        respondInteraction,
      }),
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async () => ({ close: vi.fn() }),
        watchSchedules: async () => ({ close: vi.fn() }),
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async () => ({ close: vi.fn() }),
        readSessionMeta: async () => null,
      }),
    });

    const plainApi = mountHook({
      workspaceId: 'ws-plain-ask' as WorkspaceId,
      contentMode: 'plaintext',
      writer: { respondSessionPermission },
    } as unknown as WorkspaceRuntime);

    const askOutcome = createAskUserQuestionPermissionOutcome(
      'answer',
      { env: 'Staging' },
      'claude'
    );
    await plainApi.respondToPermission('s-1' as SessionId, 'req-ask', askOutcome, {
      bindingToken: 'bt_ask_token',
    });
    expect(respondInteraction).toHaveBeenCalledWith({
      sessionId: 's-1',
      requestId: 'req-ask',
      bindingToken: 'bt_ask_token',
      answer: { kind: 'select', optionIds: ['answer'] },
      meta: { claudeCode: { askUserQuestion: { answers: { env: 'Staging' } } } },
    });
    expect(respondSessionPermission).not.toHaveBeenCalled();

    // E2EE workspaces must stay on writer (signed intent), never canonical plaintext transport.
    const e2eeApi = mountHook({
      workspaceId: 'ws-e2ee-ask' as WorkspaceId,
      contentMode: 'e2ee',
      writer: { respondSessionPermission },
    } as unknown as WorkspaceRuntime);
    await e2eeApi.respondToPermission('s-1' as SessionId, 'req-e2ee', askOutcome, {
      bindingToken: 'bt_ignored',
    });
    expect(respondSessionPermission).toHaveBeenCalledTimes(1);
  });
});

describe('usePendingInteractions canonical plaintext cloud flow', () => {
  it('streams approvals and AskUserQuestion prompts via watchInteractions and replies via interaction/respond with _meta', async () => {
    const legacyRequest = vi.fn();
    const respondInteraction = vi.fn(async () => ({
      requestId: 'req-cloud-ask',
      outcome: 'accepted' as const,
    }));
    const closeWatch = vi.fn();
    let emitEvent!: (event: {
      kind: 'snapshot' | 'replace' | 'upsert';
      revision: number;
      consistency: 'live';
      items: Array<{
        requestId: string;
        bindingToken: string;
        turnId?: string;
        title?: string;
        kind?: string;
        options: Array<{ optionId: string; name: string; kind: string }>;
        requestedAtMs: number;
        deadlineMs: number | null;
        contextComplete: boolean;
        toolCall?: Record<string, unknown>;
      }>;
    }) => void;

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        cloudDirectOnly: true,
        submit: async () => 'accepted',
        lookupReceipt: async () => 'unknown',
        stopTurn: async () => 'applied',
        stageAttachments: async () => {},
        cancelAttachmentStaging: async () => false,
        respondInteraction,
      }),
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async () => ({ close: vi.fn() }),
        watchSchedules: async () => ({ close: vi.fn() }),
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async (_sessionId, onEvent) => {
          emitEvent = onEvent as typeof emitEvent;
          onEvent({
            kind: 'snapshot',
            revision: 1,
            consistency: 'live',
            items: [
              {
                requestId: 'req-cloud-ask',
                bindingToken: 'bt_cloud_ask_1',
                turnId: 'asst-cloud-1',
                title: 'Choose deploy target',
                kind: 'other',
                options: [
                  { optionId: 'answer', name: 'Submit', kind: 'allow_once' },
                  { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
                ],
                requestedAtMs: 1_760_000_000_000,
                deadlineMs: null,
                contextComplete: true,
                toolCall: {
                  type: 'tool_call',
                  toolCallId: 'tc-ask-1',
                  title: 'Choose deploy target',
                  kind: 'other',
                  status: 'pending',
                  permissionRequest: {
                    requestId: 'req-cloud-ask',
                    options: [
                      { optionId: 'answer', name: 'Submit', kind: 'allow_once' },
                      { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
                    ],
                    _meta: {
                      claudeCode: {
                        askUserQuestion: {
                          questions: [
                            {
                              id: 'target',
                              header: 'Target',
                              question: 'Deploy where?',
                              options: [{ label: 'Staging' }, { label: 'Production' }],
                            },
                          ],
                        },
                      },
                    },
                  },
                },
              },
            ],
          });
          return { close: closeWatch };
        },
        readSessionMeta: async () => null,
      }),
    });

    const runtime = {
      workspaceId: 'jx7plaincloud' as WorkspaceId,
      contentMode: 'plaintext',
      requestSessionInteractions: legacyRequest,
    } as unknown as WorkspaceRuntime;

    let queue: InteractionQueue | undefined;
    const Probe = () => {
      queue = usePendingInteractions({
        runtime,
        machineId: 'm_remote_a' as MachineId,
        sessionId: 's-cloud-1' as SessionId,
        userId: 'cloud-user-1',
        historyBackend: 'roost',
        supported: true,
        visible: true,
        connection: 'online',
        status: 'requestPermission',
      });
      return null;
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(Probe));
    });

    expect(legacyRequest).not.toHaveBeenCalled();
    expect(queue?.pending).toHaveLength(1);
    const entry = queue!.pending[0]!;
    expect(entry.turnId).toBe('asst-cloud-1');
    expect(entry.bindingToken).toBe('bt_cloud_ask_1');
    expect(entry.askQuestionMeta?.source).toBe('claude');
    expect(entry.askQuestionMeta?.questions[0]?.header).toBe('Target');

    // Upsert merges a second approval alongside the AskUserQuestion without dropping it.
    await act(async () => {
      emitEvent({
        kind: 'upsert',
        revision: 2,
        consistency: 'live',
        items: [
          {
            requestId: 'req-cloud-exec',
            bindingToken: 'bt_cloud_exec_2',
            turnId: 'asst-cloud-1',
            title: 'Run cargo test',
            kind: 'execute',
            options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
            requestedAtMs: 1_760_000_001_000,
            deadlineMs: null,
            contextComplete: true,
          },
        ],
      });
    });
    expect(queue?.pending.map((p) => p.permission.requestId)).toEqual([
      'req-cloud-ask',
      'req-cloud-exec',
    ]);

    const outcome = createAskUserQuestionPermissionOutcome(
      'answer',
      { target: 'Staging' },
      entry.askQuestionMeta!
    );
    await act(async () => {
      await queue!.respond(entry, outcome);
    });

    expect(respondInteraction).toHaveBeenCalledWith({
      sessionId: 's-cloud-1',
      requestId: 'req-cloud-ask',
      bindingToken: 'bt_cloud_ask_1',
      answer: { kind: 'select', optionIds: ['answer'] },
      meta: { claudeCode: { askUserQuestion: { answers: { target: 'Staging' } } } },
    });
    expect(queue?.pending.map((p) => p.permission.requestId)).toEqual(['req-cloud-exec']);
    expect(legacyRequest).not.toHaveBeenCalled();
  });

  it('falls back to legacy requestSessionInteractions when canonical watchInteractions returns unsupported', async () => {
    const legacyRequest = vi.fn(async () => ({
      type: 'session/list-interactions_response' as const,
      sessionId: 's-cloud-fallback',
      pending: [],
    }));
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        cloudDirectOnly: true,
        submit: async () => 'accepted',
        lookupReceipt: async () => 'unknown',
        stopTurn: async () => 'applied',
        stageAttachments: async () => {},
        cancelAttachmentStaging: async () => false,
        respondInteraction: async () => ({ requestId: 'r', outcome: 'accepted' }),
      }),
      createWorkspaceDataTransport: () => ({
        readRuntimeState: async () => null,
        watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
        watchMachineFlock: async () => ({ close: vi.fn() }),
        watchSchedules: async () => ({ close: vi.fn() }),
        watchBots: async () => ({ close: vi.fn() }),
        watchInteractions: async () => {
          throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
        },
        readSessionMeta: async () => null,
      }),
    });

    const runtime = {
      workspaceId: 'jx7plaincloud' as WorkspaceId,
      contentMode: 'plaintext',
      requestSessionInteractions: legacyRequest,
    } as unknown as WorkspaceRuntime;

    const Probe = () => {
      usePendingInteractions({
        runtime,
        machineId: 'm_remote_a' as MachineId,
        sessionId: 's-cloud-fallback' as SessionId,
        userId: 'cloud-user-1',
        historyBackend: 'roost',
        supported: true,
        visible: true,
        connection: 'online',
        status: 'requestPermission',
      });
      return null;
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(Probe));
    });
    await vi.waitFor(() => {
      expect(legacyRequest).toHaveBeenCalledWith('m_remote_a', 's-cloud-fallback', 'cloud-user-1', {
        action: 'list',
      });
    });
  });

  it('shows a pending approval once a watch refused before the conversation existed reopens', async () => {
    let refusals = 1;
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () =>
        ({ respondInteraction: async () => ({ requestId: 'r', outcome: 'accepted' }) }) as never,
      createWorkspaceDataTransport: () =>
        ({
          watchInteractions: async (_sessionId: string, onEvent: (event: unknown) => void) => {
            if (refusals-- > 0)
              throw Object.assign(new Error('unauthorized'), { code: 'unauthorized' });
            onEvent({
              kind: 'snapshot',
              revision: 1,
              consistency: 'live',
              items: [
                {
                  requestId: 'req-late',
                  bindingToken: 'bt_late',
                  title: 'Approve edit',
                  options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
                  requestedAtMs: 1,
                  deadlineMs: null,
                  contextComplete: true,
                },
              ],
            });
            return { close: () => {} };
          },
        }) as never,
    });
    const runtime = {
      workspaceId: 'jx7plaincloud' as WorkspaceId,
      contentMode: 'plaintext',
    } as unknown as WorkspaceRuntime;
    let queue: ReturnType<typeof usePendingInteractions>;
    const Probe = () => {
      queue = usePendingInteractions({
        runtime,
        machineId: 'm_remote_a' as MachineId,
        sessionId: 's-new' as SessionId,
        userId: 'cloud-user-1',
        historyBackend: 'roost',
        supported: true,
        visible: true,
        connection: 'online',
        status: 'requestPermission',
      });
      return null;
    };
    vi.useFakeTimers();
    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => root!.render(createElement(Probe)));
      expect(queue?.pending).toEqual([]);
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(queue?.pending.map((entry) => entry.permission.requestId)).toEqual(['req-late']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to legacy requestSessionInteractions when canonical respondInteraction returns Unsupported', async () => {
    const legacySend = vi.fn(async () => ({
      type: 'session/respond-interaction_response',
      disposition: 'applied',
    }));
    const respondInteraction = vi.fn(async () => {
      throw Object.assign(new Error('Unsupported'), {
        code: -32005,
        data: { code: 'unsupported' },
      });
    });
    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () => ({
        respondInteraction,
      }),
      createWorkspaceDataTransport: () =>
        ({
          watchInteractions: async (_sessionId: string, onEvent: (ev: unknown) => void) => {
            onEvent({
              kind: 'snapshot',
              revision: 1,
              consistency: 'live',
              items: [
                {
                  requestId: 'req-fallback',
                  bindingToken: 'bt_fallback',
                  turnId: 'turn-1',
                  title: 'Approve command',
                  options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
                  requestedAtMs: 1,
                  deadlineMs: null,
                  contextComplete: true,
                },
              ],
            });
            return { close: () => {} };
          },
        }) as never,
    });
    const runtime = {
      workspaceId: 'jx7plaincloud' as WorkspaceId,
      contentMode: 'plaintext',
      requestSessionInteractions: legacySend,
    } as unknown as WorkspaceRuntime;
    let queue: ReturnType<typeof usePendingInteractions>;
    const Probe = () => {
      queue = usePendingInteractions({
        runtime,
        machineId: 'm_remote_a' as MachineId,
        sessionId: 's-fallback' as SessionId,
        userId: 'cloud-user-1',
        historyBackend: 'roost',
        supported: true,
        visible: true,
        connection: 'online',
        status: 'requestPermission',
      });
      return null;
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(createElement(Probe)));
    expect(queue?.pending).toHaveLength(1);

    await act(async () => {
      await queue!.respond(
        { ...queue!.pending[0]!, interactionId: 'int-fallback' },
        { outcome: 'selected', optionId: 'allow' }
      );
    });

    expect(respondInteraction).toHaveBeenCalledOnce();
    expect(legacySend).toHaveBeenCalledWith(
      'm_remote_a',
      's-fallback',
      'cloud-user-1',
      expect.objectContaining({
        action: 'respond',
        reply: expect.objectContaining({
          interactionId: 'int-fallback',
          requestId: 'req-fallback',
        }),
      })
    );
  });

  it('sends canonical interaction/hold with bindingToken (never interactionId), dedupes across token rotation, and quietly degrades when unsupported', async () => {
    const legacySend = vi.fn();
    let emitEvent: ((ev: unknown) => void) | null = null;
    const holdInteraction = vi
      .fn<
        (params: {
          sessionId: string;
          requestId: string;
          bindingToken: string;
        }) => Promise<{ requestId: string; outcome: 'held' | 'stale' | 'unsupported' }>
      >()
      .mockRejectedValueOnce(new Error('transient_network_drop'))
      .mockResolvedValueOnce({ requestId: 'req-hold-1', outcome: 'held' })
      .mockRejectedValueOnce(Object.assign(new Error('Unsupported'), { code: -32601 }));

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: () =>
        ({
          respondInteraction: vi.fn(async () => ({
            requestId: 'req-hold-1',
            outcome: 'accepted' as const,
          })),
          holdInteraction,
        }) as never,
      createWorkspaceDataTransport: () =>
        ({
          watchInteractions: async (_sessionId: string, onEvent: (ev: unknown) => void) => {
            emitEvent = onEvent;
            onEvent({
              kind: 'snapshot',
              revision: 1,
              consistency: 'live',
              items: [
                {
                  requestId: 'req-hold-1',
                  bindingToken: 'bt_hold_token_v1',
                  turnId: 'turn-1',
                  title: 'Ask user',
                  options: [{ optionId: 'answer', name: 'Submit', kind: 'allow_once' }],
                  requestedAtMs: 1,
                  deadlineMs: 60_000,
                  contextComplete: true,
                },
                {
                  requestId: 'req-hold-old-server',
                  bindingToken: 'bt_hold_old_server',
                  turnId: 'turn-1',
                  title: 'Ask user 2',
                  options: [{ optionId: 'answer', name: 'Submit', kind: 'allow_once' }],
                  requestedAtMs: 2,
                  deadlineMs: 60_000,
                  contextComplete: true,
                },
              ],
            });
            return { close: () => {} };
          },
        }) as never,
    });

    const runtime = {
      workspaceId: 'jx7plaincloud' as WorkspaceId,
      contentMode: 'plaintext',
      requestSessionInteractions: legacySend,
    } as unknown as WorkspaceRuntime;

    let queue: InteractionQueue | undefined;
    const Probe = ({ holdSupported }: { holdSupported: boolean }) => {
      queue = usePendingInteractions({
        runtime,
        machineId: 'm_remote_a' as MachineId,
        sessionId: 's-hold' as SessionId,
        userId: 'cloud-user-1',
        historyBackend: 'roost',
        supported: true,
        holdSupported,
        visible: true,
        connection: 'online',
        status: 'requestPermission',
      });
      return null;
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(createElement(Probe, { holdSupported: true })));
    expect(queue?.pending).toHaveLength(2);

    // First hold hits transient error -> clears in-flight dedupe so a subsequent keystroke retries.
    await act(async () => {
      queue!.hold(queue!.pending[0]!);
      await Promise.resolve();
    });
    expect(holdInteraction).toHaveBeenCalledTimes(1);
    expect(holdInteraction).toHaveBeenLastCalledWith({
      sessionId: 's-hold',
      requestId: 'req-hold-1',
      bindingToken: 'bt_hold_token_v1',
    });
    expect(queue!.isHeld(queue!.pending[0]!)).toBe(true);
    expect(legacySend).not.toHaveBeenCalled();

    // Retry succeeds with 'held'.
    await act(async () => {
      queue!.hold(queue!.pending[0]!);
      await Promise.resolve();
    });
    expect(holdInteraction).toHaveBeenCalledTimes(2);

    // Watch reconnect rotates bindingToken for the same requestId: must stay held and NOT re-send.
    await act(async () => {
      emitEvent?.({
        kind: 'replace',
        revision: 2,
        consistency: 'live',
        items: [
          {
            requestId: 'req-hold-1',
            bindingToken: 'bt_hold_token_v2',
            turnId: 'turn-1',
            title: 'Ask user',
            options: [{ optionId: 'answer', name: 'Submit', kind: 'allow_once' }],
            requestedAtMs: 1,
            deadlineMs: null,
            contextComplete: true,
          },
          {
            requestId: 'req-hold-old-server',
            bindingToken: 'bt_hold_old_server',
            turnId: 'turn-1',
            title: 'Ask user 2',
            options: [{ optionId: 'answer', name: 'Submit', kind: 'allow_once' }],
            requestedAtMs: 2,
            deadlineMs: 60_000,
            contextComplete: true,
          },
        ],
      });
    });
    expect(queue!.isHeld(queue!.pending[0]!)).toBe(true);
    await act(async () => {
      queue!.hold(queue!.pending[0]!);
      await Promise.resolve();
    });
    expect(holdInteraction).toHaveBeenCalledTimes(2);

    // Old server/executor returning -32601 degrades quietly without error or re-sending.
    await act(async () => {
      queue!.hold(queue!.pending[1]!);
      await Promise.resolve();
    });
    expect(holdInteraction).toHaveBeenCalledTimes(3);
    await act(async () => {
      queue!.hold(queue!.pending[1]!);
      await Promise.resolve();
    });
    expect(holdInteraction).toHaveBeenCalledTimes(3);

    // When holdSupported is false (old remote machine capability), hold stays local-only.
    await act(async () => root!.render(createElement(Probe, { holdSupported: false })));
    await act(async () => {
      queue!.hold({
        ...queue!.pending[1]!,
        permission: { ...queue!.pending[1]!.permission, requestId: 'req-old-cap' },
        bindingToken: 'bt_old_cap',
      });
      await Promise.resolve();
    });
    expect(holdInteraction).toHaveBeenCalledTimes(3);
    expect(legacySend).not.toHaveBeenCalled();
  });

  it('usePendingInteractions reopens canonical watch on scope_rebound closed and stops permanently on confirmed invalidated', async () => {
    vi.useFakeTimers();
    try {
      const watchCallbacks: Array<
        (event: CanonicalDataWatchEvent<CanonicalInteractionRow>) => void
      > = [];
      const watchInteractions = vi.fn(
        async (
          _sessionId: string,
          onEvent: (event: CanonicalDataWatchEvent<CanonicalInteractionRow>) => void
        ) => {
          watchCallbacks.push(onEvent);
          onEvent({
            kind: 'snapshot',
            revision: watchCallbacks.length,
            consistency: 'live',
            items: [
              {
                requestId: `req-${watchCallbacks.length}`,
                bindingToken: `bt_${watchCallbacks.length}`,
                turnId: 'turn-1',
                title: 'Approve command',
                options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
                requestedAtMs: 1,
                deadlineMs: null,
                contextComplete: true,
              },
            ],
          });
          return { close: vi.fn() };
        }
      );

      setCanonicalWorkspaceTransportProvider({
        createHistoryTransport: () => null,
        createInputTransport: () => ({
          submit: async () => 'accepted',
          lookupReceipt: async () => 'unknown',
          stopTurn: async () => 'applied',
          stageAttachments: async () => {},
          cancelAttachmentStaging: async () => false,
          respondInteraction: vi.fn(async () => ({
            requestId: 'req-1',
            outcome: 'accepted' as const,
          })),
        }),
        createWorkspaceDataTransport: () => ({
          readRuntimeState: async () => null,
          watchWorkspaceCatalog: async () => ({ close: vi.fn() }),
          watchMachineFlock: async () => ({ close: vi.fn() }),
          watchSchedules: async () => ({ close: vi.fn() }),
          watchBots: async () => ({ close: vi.fn() }),
          watchInteractions,
          readSessionMeta: async () => null,
        }),
      });

      const runtime = {
        workspaceId: 'ws-rebind-int' as WorkspaceId,
        contentMode: 'plaintext',
        requestSessionInteractions: vi.fn(),
      } as unknown as WorkspaceRuntime;

      let queue: ReturnType<typeof usePendingInteractions> | null = null;
      const Probe = () => {
        queue = usePendingInteractions({
          runtime,
          sessionId: 's-int' as SessionId,
          machineId: 'm-1' as MachineId,
          userId: 'u-1',
          historyBackend: 'roost',
          supported: true,
          visible: true,
          connection: 'online',
          status: 'requestPermission',
        });
        return null;
      };

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => root!.render(createElement(Probe)));
      expect(watchInteractions).toHaveBeenCalledTimes(1);
      expect(queue?.pending.map((p) => p.permission.requestId)).toEqual(['req-1']);

      // Recoverable closed(scope_rebound) must reopen watch and deliver fresh rows.
      await act(async () => {
        watchCallbacks[0]!({ kind: 'closed', reason: 'scope_rebound' });
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(watchInteractions).toHaveBeenCalledTimes(2);
      expect(queue?.pending.map((p) => p.permission.requestId)).toEqual(['req-2']);

      // Confirmed invalidated must clear pending and NEVER reopen.
      await act(async () => {
        watchCallbacks[1]!({ kind: 'invalidated', scopeId: 11, reason: 'unauthorized' });
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(watchInteractions).toHaveBeenCalledTimes(2);
      expect(queue?.pending).toEqual([]);
      expect(queue?.failed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
