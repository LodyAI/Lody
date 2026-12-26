// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getSessionRoomId,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { PostHogContext } from '../src/lib/posthog-context';
import type { PostHogClient } from '../src/lib/deferred-posthog';

const mocks = vi.hoisted(() => ({
  acceptSessionUserTurn: vi.fn(async () => 'written' as const),
  appendSessionHistory: vi.fn(async () => undefined),
}));

vi.mock('../src/lib/session-send-admission', () => ({
  acceptSessionUserTurn: mocks.acceptSessionUserTurn,
}));

import { useSessionDoc, type UseSessionDocResult } from '../src/hooks/use-session-doc';

const SESSION_ID = 'session-followup-1' as SessionId;
const WORKSPACE_ID = 'workspace-followup-1' as WorkspaceId;
const MACHINE_ID = 'machine-followup-1' as MachineId;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function mountSessionDoc(capture: ReturnType<typeof vi.fn>) {
  const store = createStore();
  const meta: SessionMeta = {
    id: SESSION_ID,
    userId: 'user-owner',
    machineId: MACHINE_ID,
    agentConfigId: 'agent-cfg-1',
    cliType: 'claude',
    agentType: 'claude',
    project: {
      kind: 'local',
      id: 'proj-1',
      name: 'demo',
      path: '/tmp/demo',
    } as SessionMeta['project'],
    childSessionPlacement: 'side-panel',
  } as SessionMeta;
  store.set(sessionMetaCacheAtom, {
    [getSessionRoomId(SESSION_ID)]: meta,
  });
  store.set(runtimeAtom, {
    workspaceId: WORKSPACE_ID,
    workspaceSlug: 'workspace-slug',
    writer: {
      appendSessionHistory: mocks.appendSessionHistory,
    },
  } as unknown as WorkspaceRuntime);

  let handle: UseSessionDocResult | null = null;
  function Probe() {
    handle = useSessionDoc(SESSION_ID, { enabled: false });
    return null;
  }

  const postHogClient = { capture } as unknown as PostHogClient;
  act(() => {
    root.render(
      createElement(
        PostHogContext.Provider,
        { value: { client: postHogClient } },
        createElement(Provider, { store }, createElement(Probe))
      )
    );
  });

  if (!handle) {
    throw new Error('useSessionDoc did not mount');
  }
  return handle as UseSessionDocResult;
}

describe('useSessionDoc follow-up session/chat analytics', () => {
  it('emits session/chat with is_first_message=false when a user sends a follow-up via addHistory', async () => {
    const capture = vi.fn();
    const doc = mountSessionDoc(capture);

    await doc.addHistory({
      role: 'user',
      userId: 'user-sender',
      timestamp: '2026-12-26T00:00:00.000Z',
      items: [{ type: 'text', text: 'follow-up question' }],
    });

    expect(mocks.acceptSessionUserTurn).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(
      'session/chat',
      expect.objectContaining({
        user_id: 'user-sender',
        workspace_id: WORKSPACE_ID,
        session_id: SESSION_ID,
        machine_id: MACHINE_ID,
        agent_config_id: 'agent-cfg-1',
        cli_type: 'claude',
        agent_type: 'claude',
        project_kind: 'local',
        is_first_message: false,
        session_type: 'side_chat',
        mention_count: 0,
      })
    );
  });

  it('emits session/chat with is_first_message=false when a user queues a follow-up via pushMessageQueue', async () => {
    const capture = vi.fn();
    const doc = mountSessionDoc(capture);

    await doc.pushMessageQueue({
      task: 'queued follow-up',
      userId: 'user-sender',
      userName: 'Sender',
    });

    expect(mocks.acceptSessionUserTurn).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(
      'session/chat',
      expect.objectContaining({
        user_id: 'user-sender',
        workspace_id: WORKSPACE_ID,
        session_id: SESSION_ID,
        is_first_message: false,
        session_type: 'side_chat',
      })
    );
  });

  it('does not emit session/chat for non-user history entries appended via addHistory', async () => {
    const capture = vi.fn();
    const doc = mountSessionDoc(capture);

    await doc.addHistory({
      role: 'assistant',
      timestamp: '2026-12-26T00:00:00.000Z',
      items: [{ type: 'text', text: 'assistant reply' }],
    });

    expect(mocks.appendSessionHistory).toHaveBeenCalledTimes(1);
    expect(capture).not.toHaveBeenCalled();
  });
});
