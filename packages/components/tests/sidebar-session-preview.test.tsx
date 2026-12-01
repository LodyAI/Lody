// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LoroRepo } from 'loro-repo';
import { getSessionRoomId, type SessionId, type SessionMeta } from '@lody/shared';
import type { WorkspaceRuntime } from '../src/atoms/runtime';
import { useSidebarSessionPreview } from '../src/hooks/use-sidebar-session-preview';
import {
  readSidebarSessionIndex,
  saveSidebarSessionIndex,
  SIDEBAR_SESSION_PAGE_SIZE,
} from '../src/lib/sidebar-session-index';

const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let mount: Root;
let container: HTMLDivElement;
let preview: ReturnType<typeof useSidebarSessionPreview>;
let repos: LoroRepo[];

beforeEach(() => {
  vi.stubGlobal('localStorage', window.localStorage);
  localStorage.clear();
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  repos = [];
  container = document.createElement('div');
  document.body.append(container);
  mount = createRoot(container);
});

afterEach(async () => {
  await act(async () => mount.unmount());
  container.remove();
  vi.useRealTimers();
  await Promise.all(repos.map((repo) => repo.destroy()));
  localStorage.clear();
  vi.unstubAllGlobals();
  delete actEnvironment.IS_REACT_ACT_ENVIRONMENT;
});

function Probe({ runtime }: { runtime: WorkspaceRuntime | null }) {
  preview = useSidebarSessionPreview(runtime);
  return (
    <>
      {preview?.sessions.map((session) => (
        <span key={session.id}>{session.title}</span>
      ))}
    </>
  );
}

async function fixture(workspaceId: string, count: number) {
  const repo = await LoroRepo.create({});
  repos.push(repo);
  const runtime = {
    repo,
    workspaceId,
    workspaceSlug: workspaceId,
    accountId: 'user-1',
    contentMode: 'plaintext',
  } as WorkspaceRuntime;
  const sessions = Array.from({ length: count }, (_, i) => ({
    id: ('conversation-' + i) as SessionId,
    title: workspaceId + ' conversation ' + i,
    isPinned: i === 0,
    lastMessageAt: i,
  })) as SessionMeta[];
  for (const session of sessions) await repo.upsertDocMeta(getSessionRoomId(session.id), session);
  saveSidebarSessionIndex(runtime, sessions, (session) => session.lastMessageAt ?? 0);
  return { runtime, sessions };
}

it('reads pinned and recent candidates one page at a time without listing the workspace', async () => {
  const { runtime, sessions } = await fixture('work', SIDEBAR_SESSION_PAGE_SIZE + 3);
  const newest = sessions.at(-1)!;
  await runtime.repo.upsertDocMeta(getSessionRoomId(newest.id), { isArchived: true });
  const getDocMeta = vi.spyOn(runtime.repo, 'getDocMeta');
  const list = vi.spyOn(runtime.repo, 'listDoc');
  vi.useFakeTimers();

  await act(async () => mount.render(<Probe runtime={runtime} />));
  await act(async () => vi.runAllTimersAsync());
  expect(getDocMeta).toHaveBeenCalledTimes(SIDEBAR_SESSION_PAGE_SIZE);
  expect(preview?.sessions[0]?.id).toBe(sessions[0]!.id);
  expect(preview?.sessions[1]?.id).toBe(sessions.at(-2)!.id);
  expect(preview?.sessions.some(({ id }) => id === newest.id)).toBe(false);

  await act(async () =>
    runtime.repo.upsertDocMeta(getSessionRoomId(newest.id), { isArchived: false })
  );
  expect(preview?.sessions[1]?.id).toBe(newest.id);
  await act(async () => {
    preview?.loadMore();
    await vi.runAllTimersAsync();
  });
  expect(preview?.hasMore).toBe(false);
  expect(getDocMeta).toHaveBeenCalledTimes(sessions.length + 1);
  expect(list).not.toHaveBeenCalled();
});

it('fences in-flight rows on workspace replacement and does not open a plaintext index for protected runtimes', async () => {
  const { runtime: old, sessions } = await fixture('old', 1);
  const { runtime: current } = await fixture('current', 1);
  const currentRead = old.repo.getDocMeta(getSessionRoomId(sessions[0]!.id));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  vi.spyOn(old.repo, 'getDocMeta').mockImplementation(async () => {
    await gate;
    return currentRead;
  });
  await act(async () => mount.render(<Probe runtime={old} />));
  await act(async () => mount.render(<Probe runtime={current} />));
  await act(async () => release());
  expect(container.textContent).toBe('current conversation 0');
  expect(readSidebarSessionIndex({ ...current, accountId: 'another-account' })).toEqual([]);

  const protectedRepo = await LoroRepo.create({});
  repos.push(protectedRepo);
  await protectedRepo.upsertDocMeta(getSessionRoomId('e2ee-own' as SessionId), {
    id: 'e2ee-own' as SessionId,
    title: 'encrypted conversation 0',
    lastMessageAt: 10,
  });
  const protectedRuntime = {
    repo: protectedRepo,
    workspaceId: 'current',
    workspaceSlug: 'current',
    accountId: 'user-1',
    contentMode: 'e2ee',
  } as WorkspaceRuntime;
  const protectedGetDocMeta = vi.spyOn(protectedRepo, 'getDocMeta');
  localStorage.clear();
  saveSidebarSessionIndex(
    { ...protectedRuntime, contentMode: 'plaintext' },
    [{ id: 'leaked-plaintext-hint' as SessionId, title: 'Leaked', lastMessageAt: 99 } as SessionMeta],
    (s) => s.lastMessageAt ?? 0
  );
  saveSidebarSessionIndex(
    protectedRuntime,
    [{ id: 'e2ee-own' as SessionId, title: 'encrypted conversation 0', lastMessageAt: 10 } as SessionMeta],
    (s) => s.lastMessageAt ?? 0
  );
  expect(readSidebarSessionIndex(protectedRuntime)).toEqual([]);

  await act(async () => mount.render(<Probe runtime={protectedRuntime} />));
  await vi.waitFor(() => {
    expect(container.textContent).toBe('encrypted conversation 0');
  });
  expect(protectedGetDocMeta).not.toHaveBeenCalledWith(
    getSessionRoomId('leaked-plaintext-hint' as SessionId)
  );
});

it('discovers cold-start pinned and child-boosted recent candidates in one bounded page without localStorage', async () => {
  const repo = await LoroRepo.create({});
  repos.push(repo);
  const runtime = {
    repo,
    workspaceId: 'cold-work',
    workspaceSlug: 'cold-work',
    accountId: 'user-1',
    contentMode: 'plaintext',
  } as WorkspaceRuntime;

  for (let i = 0; i < SIDEBAR_SESSION_PAGE_SIZE + 8; i++) {
    await repo.upsertDocMeta(getSessionRoomId(`cold-${i}` as SessionId), {
      id: `cold-${i}` as SessionId,
      title: `Cold conversation ${i}`,
      isPinned: i === 2,
      lastMessageAt: i * 10,
    });
  }
  // A child tab with fresh activity promotes its older root (`cold-0`) to the top of unpinned rows.
  await repo.upsertDocMeta(getSessionRoomId('cold-0-tab' as SessionId), {
    id: 'cold-0-tab' as SessionId,
    title: 'Child tab',
    parentSessionId: 'cold-0' as SessionId,
    lastMessageAt: 99_999,
  });
  // Archived root sessions never enter cold preview candidates.
  await repo.upsertDocMeta(getSessionRoomId('cold-archived' as SessionId), {
    id: 'cold-archived' as SessionId,
    title: 'Archived conversation',
    isArchived: true,
    lastMessageAt: 999_999,
  });

  expect(readSidebarSessionIndex(runtime)).toEqual([]);
  const getDocMeta = vi.spyOn(repo, 'getDocMeta');
  const listDoc = vi.spyOn(repo, 'listDoc');

  await act(async () => mount.render(<Probe runtime={runtime} />));
  await vi.waitFor(() => {
    expect(preview?.loading).toBe(false);
    expect(preview?.sessions).toHaveLength(SIDEBAR_SESSION_PAGE_SIZE);
  });

  expect(preview?.sessions[0]?.id).toBe('cold-2');
  expect(preview?.sessions[1]?.id).toBe('cold-0');
  expect(preview?.sessions.some((s) => s.id === 'cold-archived')).toBe(false);
  expect(preview?.sessions.some((s) => s.id === 'cold-0-tab')).toBe(false);
  expect(getDocMeta).toHaveBeenCalledTimes(SIDEBAR_SESSION_PAGE_SIZE);
  expect(listDoc).not.toHaveBeenCalled();
  expect(readSidebarSessionIndex(runtime)).toEqual([]);
});
