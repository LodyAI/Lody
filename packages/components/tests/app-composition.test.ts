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
