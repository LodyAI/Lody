// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveAppComposition } from '../src/lib/app-composition';
import { localWorkspaceErrorText } from '../src/components/local-workspaces/local-workspace-error';
import { isSyncedFolder } from '../src/components/local-workspaces/synced-folder';
import {
  readMoveToStart,
  startLocalWorkspaceMove,
} from '../src/components/local-workspaces/start-move';
import { LocalWorkspaceMoveCard } from '../src/components/local-workspaces/local-workspace-notices';
import { QueryClientProvider } from '@tanstack/react-query';
import { createStore, Provider as JotaiProvider } from 'jotai';
import type { WorkspaceId } from '@lody/shared';
import { currentWorkspaceIdAtom } from '../src/atoms/workspace-context';
import { createTestQueryClient } from '../src/lib/query-client';
import { clearLocalAuthState } from '../src/lib/auth';
import { createTestI18n, withTestI18n } from './test-i18n';

const { move, list } = vi.hoisted(() => ({
  move: vi.fn(),
  list: vi.fn(async (): Promise<unknown> => null),
}));
vi.mock('@/lib/electron-ipc-client', () => ({
  getIpcServices: () => ({ localWorkspaces: { move, list } }),
}));

describe('resolveAppComposition', () => {
  const signedOut = { signedIn: false, signInRequested: false, lastOpenedLocal: false };
  const signedIn = { ...signedOut, signedIn: true };
  it.each([
    ['/', signedOut, 'local'],
    ['/onboarding', signedOut, 'local'],
    ['/onboarding', { ...signedOut, signInRequested: true }, 'cloud'],
    ['/login', signedOut, 'cloud'],
    ['/', signedIn, 'cloud'],
    ['/', { ...signedIn, lastOpenedLocal: true }, 'local'],
    ['/onboarding', signedIn, 'cloud'],
    ['/lw_one/chat', signedIn, 'local'],
    ['/lw_one/chat', signedOut, 'local'],
    ['/acme/chat', signedIn, 'cloud'],
    ['/workspace/create', signedOut, 'cloud'],
  ] as const)('%s with %o opens the %s tree', (pathname, state, expected) => {
    expect(resolveAppComposition({ pathname, ...state })).toBe(expected);
  });
});

describe('localWorkspaceErrorText', () => {
  const t = ((key: string) => key) as never;
  it('names known failures behind the IPC prefix and keeps unknown detail', () => {
    expect(
      localWorkspaceErrorText(
        new Error("Error invoking remote method 'x': Error: LOCAL_WORKSPACE_IN_USE: held"),
        t
      )
    ).toBe('localWorkspace.error.inUse');
    expect(localWorkspaceErrorText('boom', t)).toBe('localWorkspace.error.other');
  });
});

describe('isSyncedFolder', () => {
  it.each([
    ['/Users/a/Library/Mobile Documents/com~apple~CloudDocs/Notes', true],
    ['/Users/a/Library/CloudStorage/OneDrive-Personal', true],
    ['/Users/a/Dropbox (Personal)/work', true],
    ['C:\\Users\\a\\OneDrive - Acme\\Lody', true],
    ['/home/a/Google Drive', true],
    ['/home/a/projects/dropbox-client', false],
    ['/home/a/Documents', false],
  ])('%s: %s', (path, expected) => {
    expect(isSyncedFolder(path)).toBe(expected);
  });
});

describe('startLocalWorkspaceMove', () => {
  beforeEach(() => {
    localStorage.clear();
    move.mockReset();
  });
  afterEach(() => vi.restoreAllMocks());

  it('forgets the move only once the daemon has taken it over', async () => {
    move.mockRejectedValueOnce(new Error('daemon is restarting'));
    await expect(startLocalWorkspaceMove('lw_one', 'cloud-1')).rejects.toThrow('restarting');
    expect(readMoveToStart('cloud-1')).toBe('lw_one');
    expect(readMoveToStart('cloud-2')).toBeNull();

    move.mockResolvedValueOnce(undefined);
    await startLocalWorkspaceMove('lw_one', 'cloud-1');
    expect(move).toHaveBeenLastCalledWith({
      workspaceId: 'lw_one',
      targetWorkspaceId: 'cloud-1',
    });
    expect(readMoveToStart('cloud-1')).toBeNull();
  });
});

describe('useLocalWorkspace', () => {
  it('opens a workspace only while its folder is usable', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('__LODY_LOCAL_WORKSPACES__', true);
    const listing = (state: string) => ({
      ownerUserId: 'local:owner',
      workspaces: [{ workspaceId: 'lw_notes', name: 'Notes', directory: '/notes', state }],
    });
    list.mockResolvedValue(listing('missing'));
    const local = await import('../src/providers/local-platform-provider');
    let workspace: { id: string } | null | undefined;
    let state: string | undefined;
    const Probe = () => {
      workspace = local.useLocalWorkspace('lw_notes');
      state = local.useLocalWorkspaceListing()?.[0]?.state;
      return null;
    };
    const root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Probe)));
    await act(() => local.refreshLocalWorkspaces());
    expect(state).toBe('missing');
    expect(workspace).toBeNull();

    list.mockResolvedValue(listing('open'));
    await act(() => local.refreshLocalWorkspaces());
    expect(workspace?.id).toBe('lw_notes');
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
});

describe('LocalWorkspaceMoveCard', () => {
  const testI18n = createTestI18n({ keyLabels: true, exposeValues: true });

  beforeEach(() => {
    localStorage.clear();
    list.mockReset();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('__LODY_LOCAL_WORKSPACES__', true);
  });

  afterEach(async () => {
    localStorage.clear();
    list.mockResolvedValue({
      ownerUserId: 'local:owner',
      workspaces: [{ workspaceId: 'lw_idle', name: 'Idle', directory: '/idle', state: 'open' }],
    });
    const local = await import('../src/providers/local-platform-provider');
    await local.refreshLocalWorkspaces();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('preserves folder directory across null transitions for the same workspace without leaking to another', async () => {
    const folder = '/private/tmp/my folders/Notes elsewhere';
    list.mockResolvedValue({
      ownerUserId: 'local:owner',
      workspaces: [
        {
          workspaceId: 'lw_notes',
          name: 'Notes',
          directory: folder,
          state: 'open',
          move: { targetWorkspaceId: 'cloud-1', state: 'copying', uploaded: 1 },
        },
      ],
    });
    const local = await import('../src/providers/local-platform-provider');
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          withTestI18n(createElement(LocalWorkspaceMoveCard, { workspaceId: 'cloud-1' }), testI18n)
        )
      );
      await act(() => local.refreshLocalWorkspaces());

      list.mockResolvedValue({
        ownerUserId: 'local:owner',
        workspaces: [
          {
            workspaceId: 'lw_notes',
            name: 'Notes',
            directory: null,
            state: 'open',
            move: { targetWorkspaceId: 'cloud-1', state: 'copying', uploaded: 2 },
          },
        ],
      });
      await act(() => local.refreshLocalWorkspaces());

      list.mockResolvedValue({ ownerUserId: 'local:owner', workspaces: [] });
      await act(() => local.refreshLocalWorkspaces());

      const movedNotes = container.querySelector(
        '[data-testid="local-workspace-moved"]'
      )?.textContent;
      expect(movedNotes).toContain('localWorkspace.moved.folder');
      expect(movedNotes).toContain(folder);

      list.mockResolvedValue({
        ownerUserId: 'local:owner',
        workspaces: [
          {
            workspaceId: 'lw_default',
            name: 'Lody',
            directory: null,
            state: 'open',
            move: { targetWorkspaceId: 'cloud-1', state: 'copying', uploaded: 1 },
          },
        ],
      });
      await act(() => local.refreshLocalWorkspaces());

      list.mockResolvedValue({
        ownerUserId: 'local:owner',
        workspaces: [{ workspaceId: 'lw_idle', name: 'Idle', directory: '/idle', state: 'open' }],
      });
      await act(() => local.refreshLocalWorkspaces());

      const movedDefault = container.querySelector(
        '[data-testid="local-workspace-moved"]'
      )?.textContent;
      expect(movedDefault).toContain('localWorkspace.moved.message');
      expect(movedDefault).not.toContain(folder);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe('MachineRpcQueryCacheGuard', () => {
  it('clears the entire QueryClient cache when local auth state is cleared', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { MachineRpcQueryCacheGuard } = await import('../src/routes/__root');
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(['convex-swr', 'session-1', 'projects:list', '{}'], {
      value: [{ id: 'p-1' }],
    });
    queryClient.setQueryData(['machine-rpc', 'ws-1', 'm-1'], { ok: true });
    queryClient.setQueryData(['account', 'me'], { id: 'u-1' });
    expect(queryClient.getQueryCache().getAll()).toHaveLength(3);

    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(MachineRpcQueryCacheGuard)
          )
        )
      );

      await act(async () => {
        clearLocalAuthState();
      });

      expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('evicts machine-rpc and pr-diff queries for the previous workspace on workspace switch', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { MachineRpcQueryCacheGuard } = await import('../src/routes/__root');
    const queryClient = createTestQueryClient();
    const store = createStore();
    store.set(currentWorkspaceIdAtom, 'ws-1' as WorkspaceId);

    queryClient.setQueryData(['machine-rpc', 'ws-1', 'm-1'], { ok: true });
    queryClient.setQueryData(['pr-diff', 'ws-1', 'u-1', 'repo-1', 'changes'], { files: [] });
    queryClient.setQueryData(['pr-diff', 'ws-1', 'u-1', 'repo-1', 'file', 'a', 'b', 'x.ts'], {
      content: 'old',
    });
    queryClient.setQueryData(['machine-rpc', 'ws-2', 'm-2'], { ok: true });
    queryClient.setQueryData(['pr-diff', 'ws-2', 'u-1', 'repo-2', 'changes'], { files: [] });

    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          createElement(
            JotaiProvider,
            { store },
            createElement(
              QueryClientProvider,
              { client: queryClient },
              createElement(MachineRpcQueryCacheGuard)
            )
          )
        )
      );

      await act(async () => {
        store.set(currentWorkspaceIdAtom, 'ws-2' as WorkspaceId);
      });

      expect(queryClient.getQueryData(['machine-rpc', 'ws-1', 'm-1'])).toBeUndefined();
      expect(
        queryClient.getQueryData(['pr-diff', 'ws-1', 'u-1', 'repo-1', 'changes'])
      ).toBeUndefined();
      expect(
        queryClient.getQueryData(['pr-diff', 'ws-1', 'u-1', 'repo-1', 'file', 'a', 'b', 'x.ts'])
      ).toBeUndefined();
      expect(queryClient.getQueryData(['machine-rpc', 'ws-2', 'm-2'])).toEqual({ ok: true });
      expect(queryClient.getQueryData(['pr-diff', 'ws-2', 'u-1', 'repo-2', 'changes'])).toEqual({
        files: [],
      });
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
