// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { atom, createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineId, SessionId, SessionMeta, WorkspaceId } from '@lody/shared';
import { initI18n } from '../src/i18n';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms';
import type { WorkspaceRuntime } from '../src/atoms/runtime';
import type { SessionSharingState } from '../src/lib/session-sharing';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastSuccess: vi.fn(),
  writeTextToClipboard: vi.fn(async () => true),
  deletePrCacheEntriesForSession: vi.fn(async () => undefined),
  archiveSession: vi.fn(async () => undefined),
  restoreSession: vi.fn(async () => undefined),
  deleteArchivedSession: vi.fn(async () => undefined),
  confirmAndArchiveSession: vi.fn(async () => true),
  canDeleteSession: vi.fn(() => true),
  showSessionSharing: true,
  sharingState: {
    visibility: 'private',
    access: 'edit',
    privateReason: 'machine',
    canManage: true,
    machineId: 'machine-1' as MachineId,
    localProjectId: null,
    machineName: 'MacBook',
    projectName: null,
  } as SessionSharingState,
  shareWithTeam: vi.fn(async () => undefined),
  exportAllowed: true,
  canForkSession: vi.fn(() => true),
  canForkSessionToWorktree: vi.fn(() => true),
  canForkSessionToNewSession: vi.fn(() => true),
  forkBlockedByAgentSwitch: false,
  dirtyForkConfirmation: null as null | {
    source: SessionMeta;
    turnId: string;
    targetSessionId: SessionId;
  },
  startFork: vi.fn(),
  cancelDirtyFork: vi.fn(),
  confirmDirtyFork: vi.fn(),
  retryFork: vi.fn(),
  dismissFork: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ navigate: mocks.navigate }),
}));

vi.mock('@/atoms/runtime', async () => {
  const { atom: createAtom } = await import('jotai');
  return { activeWorkspaceRuntimeAtom: createAtom<WorkspaceRuntime | null>(null) };
});

vi.mock('@/lib/e2ee-account', () => ({
  useWorkspaceLocalAccountId: () => 'user-owner',
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    error: (...args: unknown[]) => mocks.toastError(...args),
    info: (...args: unknown[]) => mocks.toastInfo(...args),
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
  },
}));

vi.mock('@/lib/clipboard', () => ({
  writeTextToClipboard: (...args: unknown[]) => mocks.writeTextToClipboard(...args),
}));

vi.mock('@/lib/github-pr-cache', () => ({
  deletePrCacheEntriesForSession: (...args: unknown[]) =>
    mocks.deletePrCacheEntriesForSession(...args),
}));

vi.mock('@/hooks/use-workspace-feature', () => ({
  useWorkspaceFeature: () => mocks.exportAllowed,
}));

vi.mock('@/hooks/use-workspace-members', () => ({
  useWorkspaceMembers: () => ({
    members: [],
    isLoading: false,
    error: false,
    retry: vi.fn(),
  }),
}));

vi.mock('@/hooks/use-session-sharing', () => ({
  useSessionSharing: () => ({
    showSessionSharing: mocks.showSessionSharing,
    resolve: () => mocks.sharingState,
    shareWithTeam: (...args: unknown[]) => mocks.shareWithTeam(...args),
  }),
}));

vi.mock('@/hooks/use-session-actions', () => ({
  useSessionActions: () => ({
    archiveSession: mocks.archiveSession,
    restoreSession: mocks.restoreSession,
    deleteArchivedSession: mocks.deleteArchivedSession,
  }),
  isArchivedLocalProjectRestoreUnavailableError: (error: unknown) =>
    error instanceof Error && error.message === 'local-project-unavailable',
  isArchivedInputCleanupPendingError: (error: unknown) =>
    error instanceof Error && error.message === 'cleanup-pending',
}));

vi.mock('@/components/sessions/session-sub-conversation-confirmation', () => ({
  useArchiveSessionWithConfirmation: () => mocks.confirmAndArchiveSession,
}));

vi.mock('@/hooks/use-session-delete-guard', () => ({
  useCanPermanentlyDeleteSession: () => mocks.canDeleteSession,
  isSessionDeleteDeniedError: (error: unknown) =>
    error instanceof Error && error.message === 'delete-denied',
}));

vi.mock('@/hooks/use-resolved-machine-meta', () => ({
  useResolvedMachineMeta: () => ({ machine: null }),
}));

vi.mock('@/hooks/use-session-fork-capabilities', () => ({
  useSessionForkCapabilities: () => ({
    canForkSession: mocks.canForkSession,
    canForkSessionToWorktree: mocks.canForkSessionToWorktree,
    canForkSessionToNewSession: mocks.canForkSessionToNewSession,
  }),
}));

vi.mock('@/hooks/use-session-doc', () => ({
  useSessionDocSyncState: () => ({
    forkBlockedByAgentSwitch: mocks.forkBlockedByAgentSwitch,
  }),
}));

vi.mock('@/hooks/use-optimistic-session-fork', () => ({
  useOptimisticForkRecord: () => null,
  useSessionForkController: () => ({
    dirtyForkConfirmation: mocks.dirtyForkConfirmation,
    isOptimisticFork: () => false,
    getForkingTurnId: () => undefined,
    startFork: mocks.startFork,
    retryFork: mocks.retryFork,
    dismissFork: mocks.dismissFork,
    confirmDirtyFork: mocks.confirmDirtyFork,
    cancelDirtyFork: mocks.cancelDirtyFork,
  }),
}));

vi.mock('@/components/sessions/chat-share-image-dialog', () => ({
  ChatShareImageDialog: ({
    open,
    session,
    onCompleted,
  }: {
    open: boolean;
    session: SessionMeta | null;
    onCompleted?: (action: 'copied' | 'saved') => void;
  }) =>
    open ? (
      <div data-testid="mock-share-image-dialog">
        <span>{session?.id}</span>
        <button type="button" onClick={() => onCompleted?.('copied')}>
          Complete share image
        </button>
      </div>
    ) : null,
}));

import { activeWorkspaceRuntimeAtom } from '../src/atoms/runtime';
import {
  useBotPanelSessionActions,
  type UseBotPanelSessionActionsResult,
} from '../src/components/bot/bot-panel-session-actions';
import type { SessionChatInterfaceHandle } from '../src/components/sessions/session-chat-interface';

const activeSession = {
  id: 'sess-active' as SessionId,
  machineId: 'machine-1' as MachineId,
  userId: 'user-owner',
  createdAt: '2026-07-29T00:00:00.000Z',
  title: '更新 agy 绑定版本到最新',
  project: { kind: 'github', repoFullName: 'acme/lody', branch: 'main' },
  repoFullName: 'acme/lody',
  pullRequests: [{ number: 12, url: 'https://github.com/acme/lody/pull/12', status: 'open' }],
} as unknown as SessionMeta;

const inactiveSession = {
  id: 'sess-inactive' as SessionId,
  machineId: 'machine-1' as MachineId,
  userId: 'user-owner',
  createdAt: '2026-07-29T00:00:00.000Z',
  title: 'Background tab',
} as SessionMeta;

describe('useBotPanelSessionActions', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let latest: UseBotPanelSessionActionsResult | null = null;
  const onOpenPanelSession = vi.fn();
  const onClosePanelSessionTab = vi.fn();
  const cancelShareImageSelection = vi.fn();
  const startShareImageSelection = vi.fn(
    (messages: unknown[], onConfirm: (selected: unknown[]) => void) => {
      onConfirm(messages);
    }
  );
  const chatRef = {
    getLastAssistantTurnId: vi.fn(() => 'turn-assistant-1'),
    getShareImageData: vi.fn(async () => ({
      messages: [{ id: 'm1', role: 'assistant', text: 'Done' }],
      sourceRuntime: { workspaceId: 'ws-1', contentMode: 'plaintext' } as WorkspaceRuntime,
      agentName: 'Codex',
    })),
    startShareImageSelection,
    cancelShareImageSelection,
  } as unknown as SessionChatInterfaceHandle;

  function Harness({ session }: { session: SessionMeta | null }) {
    const result = useBotPanelSessionActions({
      activePanelSession: session,
      realPanelSessionIds: new Set(session ? [session.id] : []),
      getChatRef: (id) => (id === activeSession.id ? chatRef : null),
      onOpenPanelSession,
      onClosePanelSessionTab,
    });
    useEffect(() => {
      latest = result;
    });
    return <>{result.dialogs}</>;
  }

  function renderWithStore(session: SessionMeta | null = activeSession) {
    const store = createStore();
    store.set(currentWorkspaceIdAtom, 'ws-1' as WorkspaceId);
    store.set(currentWorkspaceSlugAtom, 'acme');
    store.set(
      activeWorkspaceRuntimeAtom as unknown as ReturnType<typeof atom<WorkspaceRuntime | null>>,
      {
        workspaceId: 'ws-1',
        contentMode: 'plaintext',
      } as WorkspaceRuntime
    );
    return act(async () => {
      root?.render(
        <Provider store={store}>
          <Harness session={session} />
        </Provider>
      );
    });
  }

  beforeEach(async () => {
    await initI18n('en');
    vi.clearAllMocks();
    mocks.confirmAndArchiveSession.mockResolvedValue(true);
    mocks.canDeleteSession.mockReturnValue(true);
    mocks.showSessionSharing = true;
    mocks.sharingState = {
      visibility: 'private',
      access: 'edit',
      privateReason: 'machine',
      canManage: true,
      machineId: 'machine-1' as MachineId,
      localProjectId: null,
      machineName: 'MacBook',
      projectName: null,
    };
    mocks.exportAllowed = true;
    mocks.canForkSession.mockReturnValue(true);
    mocks.canForkSessionToWorktree.mockReturnValue(true);
    mocks.canForkSessionToNewSession.mockReturnValue(true);
    mocks.forkBlockedByAgentSwitch = false;
    mocks.dirtyForkConfirmation = null;
    latest = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('portals headerMenuContainer only for the active panel session and wires full editable actions', async () => {
    const host = document.createElement('div');
    await renderWithStore(activeSession);

    const activeProps = latest!.getSessionProps(activeSession, {
      isActive: true,
      menuContainer: host,
    });
    const inactiveProps = latest!.getSessionProps(inactiveSession, {
      isActive: false,
      menuContainer: host,
    });

    expect(activeProps.headerMenuContainer).toBe(host);
    expect(inactiveProps.headerMenuContainer).toBeNull();
    expect(activeProps.onArchiveSession).toBeTypeOf('function');
    expect(activeProps.onRestoreSession).toBeTypeOf('function');
    expect(activeProps.onDeleteSession).toBeTypeOf('function');
    expect(activeProps.onShareWithTeam).toBeTypeOf('function');
    expect(activeProps.onShareAsImage).toBeTypeOf('function');
    expect(activeProps.onForkSession).toBeTypeOf('function');
    expect(activeProps.forkWorktreeAvailability).toBe('available');
    expect(activeProps.forkNewSessionAvailable).toBe(true);
  });

  it('closes the panel tab only when archiving is confirmed', async () => {
    await renderWithStore(activeSession);
    const props = latest!.getSessionProps(activeSession, { isActive: true, menuContainer: null });

    mocks.confirmAndArchiveSession.mockResolvedValueOnce(false);
    await act(async () => {
      await props.onArchiveSession?.();
    });
    expect(onClosePanelSessionTab).not.toHaveBeenCalled();

    mocks.confirmAndArchiveSession.mockResolvedValueOnce(true);
    await act(async () => {
      await props.onArchiveSession?.();
    });
    expect(mocks.confirmAndArchiveSession).toHaveBeenLastCalledWith(activeSession.id);
    expect(onClosePanelSessionTab).toHaveBeenCalledWith(activeSession.id);
  });

  it('gates permanent deletion and requires confirmation before deleting and closing the tab', async () => {
    mocks.canDeleteSession.mockReturnValue(false);
    await renderWithStore(activeSession);
    expect(
      latest!.getSessionProps(activeSession, { isActive: true, menuContainer: null }).onDeleteSession
    ).toBeUndefined();

    mocks.canDeleteSession.mockReturnValue(true);
    await renderWithStore(activeSession);
    const props = latest!.getSessionProps(activeSession, { isActive: true, menuContainer: null });
    await act(async () => {
      await props.onDeleteSession?.();
    });

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Delete permanently?');
    expect(mocks.deleteArchivedSession).not.toHaveBeenCalled();

    const confirmButton = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes('Delete permanently')
    );
    expect(confirmButton).toBeDefined();
    await act(async () => {
      confirmButton!.click();
    });
    expect(mocks.deleteArchivedSession).toHaveBeenCalledWith(activeSession.id);
    expect(mocks.deletePrCacheEntriesForSession).toHaveBeenCalledTimes(1);
    expect(onClosePanelSessionTab).toHaveBeenCalledWith(activeSession.id);
  });

  it('runs team share confirmation and share-as-image flows identically to normal sessions', async () => {
    await renderWithStore(activeSession);
    const props = latest!.getSessionProps(activeSession, { isActive: true, menuContainer: null });

    await act(async () => {
      await props.onShareWithTeam?.();
    });
    const shareConfirmBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes('Share and copy link')
    );
    expect(shareConfirmBtn).toBeDefined();
    await act(async () => {
      shareConfirmBtn!.click();
    });
    expect(mocks.shareWithTeam).toHaveBeenCalledWith(mocks.sharingState);
    expect(mocks.writeTextToClipboard).toHaveBeenCalledWith(
      expect.stringContaining(`/acme/sessions/${activeSession.id}`)
    );

    await act(async () => {
      await props.onShareAsImage?.();
    });
    const imageDialog = document.querySelector('[data-testid="mock-share-image-dialog"]');
    expect(imageDialog?.textContent).toContain(activeSession.id);
    const completeButton = imageDialog?.querySelector<HTMLButtonElement>('button');
    await act(async () => {
      completeButton!.click();
    });
    expect(cancelShareImageSelection).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Image copied to clipboard');
  });

  it('forwards fork requests and hides mutating actions for read-only sessions', async () => {
    await renderWithStore(activeSession);
    const props = latest!.getSessionProps(activeSession, { isActive: true, menuContainer: null });
    await act(async () => {
      await props.onForkSession?.('new-worktree');
    });
    expect(mocks.startFork).toHaveBeenCalledWith(
      activeSession,
      'turn-assistant-1',
      'worktree',
      { draft: undefined }
    );

    mocks.sharingState = { ...mocks.sharingState, access: 'read' };
    await renderWithStore(activeSession);
    const readOnlyProps = latest!.getSessionProps(activeSession, {
      isActive: true,
      menuContainer: null,
    });
    expect(readOnlyProps.onArchiveSession).toBeUndefined();
    expect(readOnlyProps.onRestoreSession).toBeUndefined();
    expect(readOnlyProps.onDeleteSession).toBeUndefined();
    expect(readOnlyProps.onShareWithTeam).toBeUndefined();
    expect(readOnlyProps.onShareAsImage).toBeUndefined();
    expect(readOnlyProps.onForkSession).toBeUndefined();
    expect(readOnlyProps.onForkLastAssistant).toBeUndefined();
  });

  it('handles restore errors without closing the tab and surfaces dirty-worktree fork confirmation', async () => {
    mocks.restoreSession.mockRejectedValueOnce(new Error('local-project-unavailable'));
    await renderWithStore(activeSession);
    const props = latest!.getSessionProps(activeSession, { isActive: true, menuContainer: null });

    await act(async () => {
      await props.onRestoreSession?.();
    });
    expect(mocks.toastInfo).toHaveBeenCalledWith(
      'Re-add this local project to restore its conversations.'
    );
    expect(onClosePanelSessionTab).not.toHaveBeenCalled();

    mocks.dirtyForkConfirmation = {
      source: activeSession,
      turnId: 'turn-assistant-1',
      targetSessionId: 'sess-fork-target' as SessionId,
    };
    await renderWithStore(activeSession);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Uncommitted changes found'
    );
    const continueBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes('Continue from committed HEAD')
    );
    expect(continueBtn).toBeDefined();
    await act(async () => {
      continueBtn!.click();
    });
    expect(mocks.confirmDirtyFork).toHaveBeenCalledTimes(1);
  });
});
