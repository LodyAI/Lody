// @vitest-environment jsdom
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSessionRoomId, type SessionId, type SessionMeta, type WorkspaceId } from '@lody/shared';
import { sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { usePermissionResponse } from '../src/hooks/use-permission-response';
import { setCanonicalWorkspaceTransportProvider } from '../src/providers/canonical-app-server-registry';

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
});
