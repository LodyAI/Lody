// @vitest-environment jsdom
import { useVisibleSessionMetas } from '../src/hooks/use-visible-session-metas';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider } from 'jotai';
import {
  createRouter,
  createRootRoute,
  createRoute,
  createMemoryHistory,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import {
  createStaticStore,
  type CloudApi,
  type E2eeWorkspaceRuntime,
  type PlatformProvider,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TEST_CLOUD_PLATFORM } from './test-platform';
import {
  createTourStore,
  DEFAULT_TOUR_IDENTITY,
  TOUR_USER_ID,
  TOUR_WORKSPACE_ID,
  TOUR_WORKSPACE_SLUG,
  buildTourStableSession,
  TOUR_AGENT_CONFIG_ID,
  TOUR_MACHINE_ID,
  buildTourMachine,
} from '../src/components/onboarding/tour/tour-fixtures';
import { runtimeAtom } from '../src/atoms/runtime';
import { runtimeInitializingAtom } from '../src/atoms/control-connection';
import { localProbeAttemptedAtom, localProbeResultAtom } from '../src/atoms/local-probe';
import {
  docMetaCacheReadyAtom,
  docMetaCacheScopeAtom,
  machineMetaCacheAtom,
  sessionMetaCacheAtom,
} from '../src/atoms/doc-meta';
import { LoroRepo } from 'loro-repo';
import {
  getMachineRoomId,
  getSessionRoomId,
  readSessionOperationTargets,
  isLoroRepoDocDeleted,
  type SessionMeta,
  type SessionId,
} from '@lody/shared';
import { createDirectWorkspaceWriter } from '../src/providers/workspace-writer-impl';
import type { MobileHomeScreenProps } from '../src/components/mobile/mobile-home-screen';
import type { ChatLandingViewProps } from '../src/components/chat/chat-landing-view';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { AuthenticatedConvexContext } from '../src/hooks/use-authenticated-convex';
import { StableSessionContext } from '../src/hooks/useStableSession';
import { initI18n } from '../src/i18n';
import {
  buildChatLandingDraftKey,
  buildChatLandingSurfaceDraftKey,
  chatLandingDraftSessionIdAtomFamily,
  chatLandingPendingFilesAtomFamily,
  chatLandingPendingImagesAtomFamily,
} from '../src/atoms/chat-landing-draft';
import { chatLandingSessionStateAtomFamily } from '../src/atoms/local-storage-cache';
import { createSessionSendResources } from '../src/lib/session-send-resources';
import { writeChatLandingDefaults } from '../src/lib/chat-landing-defaults';
import type { WorkspaceWriter } from '../src/providers/workspace-writer';

vi.hoisted(() => {
  document.queryCommandSupported = () => false;
});
vi.mock('../src/hooks/useOrganization', () => ({
  useOrganization: () => ({
    activeOrganization: { id: 'onboarding-tour-workspace', slug: 'your-workspace', members: [] },
    organizations: [
      { id: 'onboarding-tour-workspace', slug: 'your-workspace', name: 'Synthetic workspace' },
    ],
    switchOrganization: async () => {},
  }),
}));
vi.mock('../src/providers/convex-provider', async (original) => ({
  ...(await original<object>()),
  useAuthClient: () => ({ useActiveOrganization: () => ({ data: null }) }),
}));
// The view leaf is replaced by its controlled contract: the prompt, submit and Cancel.
vi.mock('../src/components/chat/chat-landing-view', () => ({
  ChatLandingView: (props: ChatLandingViewProps) => (
    <div data-layout={props.layout ?? 'page'}>
      {props.topSelector}
      <textarea
        aria-label="New chat"
        id={props.promptId}
        value={props.submissionPending ? '' : props.promptValue}
        onChange={(event) => props.onPromptChange(event.target.value)}
      />
      <button
        type="button"
        data-testid="composer-send"
        disabled={props.submitDisabled}
        onClick={props.onSubmit}
      >
        {props.submitLabel}
      </button>
      {props.onCancel ? (
        <button
          type="button"
          data-testid="composer-cancel"
          disabled={props.submissionPending}
          onClick={props.onCancel}
        >
          {props.cancelLabel}
        </button>
      ) : null}
      <p data-composer-status>{props.composerStatusMessage}</p>
    </div>
  ),
}));
const mobile = vi.hoisted(() => ({ enabled: false }));
vi.mock('../src/hooks/use-mobile', async (original) => ({
  ...(await original<object>()),
  useIsMobile: () => mobile.enabled,
}));
vi.mock('../src/components/mobile/mobile-home-screen', () => ({
  MobileHomeScreen: (props: MobileHomeScreenProps) => (
    <>
      <output>{JSON.stringify(props.chats.map((chat) => chat.id))}</output>
      <button onClick={props.onShowArchivedToggle}>Show archive</button>
      <button onClick={() => props.onChatArchive?.('private-history')}>Archive history</button>
      <button onClick={() => props.onChatRestore?.('private-history')}>Restore history</button>
      <button
        onClick={() => {
          void props.onChatPermanentDelete?.(['private-history']);
        }}
      >
        Delete history
      </button>
      <button onClick={() => props.onChatTogglePin?.('private-history', true)}>Pin history</button>
      {props.onOnboardingConnectMachine ? (
        <button
          type="button"
          data-testid="mobile-onboarding-connect"
          onClick={props.onOnboardingConnectMachine}
        >
          Connect E2EE machine
        </button>
      ) : null}
    </>
  ),
}));
import { ChatLanding } from '../src/components/chat/chat-landing';
import * as cliApiKey from '../src/lib/cli-api-key';
import { TodayConvertDialog } from '../src/components/today/today-convert-dialog';
import { TodayMobileContext } from '../src/components/today/outline.stylex';
import { ArchiveView } from '../src/components/archive/archive-view';
import { LoroAppSidebar } from '../src/components/loro-app-sidebar';
import {
  chatScopeAtom,
  archiveScopeAtom,
  taskOwnerSelectionAtom,
} from '../src/atoms/sidebar-state';
import {
  readSidebarSessionIndex,
  saveSidebarSessionIndex,
  SIDEBAR_SESSION_INDEX_PREFIX,
  SIDEBAR_SESSION_PAGE_SIZE,
} from '../src/lib/sidebar-session-index';
import {
  ARCHIVE_SESSION_INDEX_PREFIX,
  ARCHIVE_SESSION_PAGE_SIZE,
} from '../src/lib/archive-session-index';
import { unhydratedArchivedRoomsAtom } from '../src/atoms/doc-meta';

const previousScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  mobile.enabled = false;
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await initI18n('en');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  if (previousScrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', previousScrollTo);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
});

function SidebarReadAccessProbe() {
  const access = useVisibleSessionMetas();
  return <output data-read-only-ids>{JSON.stringify([...access.historyOnlySessionIds])}</output>;
}

async function renderLanding(
  configure?: (store: ReturnType<typeof createTourStore>) => void,
  surface: 'chat' | 'archive' | 'sidebar' = 'chat',
  landing: ReactNode = <ChatLanding workspaceSlug={TOUR_WORKSPACE_SLUG} />,
  e2eeRuntime?: E2eeWorkspaceRuntime,
  sidebarReady = true
) {
  const store = createTourStore(DEFAULT_TOUR_IDENTITY);
  store.set(runtimeAtom, {
    ...store.get(runtimeAtom)!,
    contentMode: 'e2ee',
    accountId: TOUR_USER_ID,
    setEagerSyncVisibleSessionIds: () => {},
    clearEagerSyncVisibleSessionIds: () => {},
  });
  store.set(workspaceContentModeAtom, {
    accountId: TOUR_USER_ID,
    workspaceSlug: TOUR_WORKSPACE_SLUG,
    workspaceId: TOUR_WORKSPACE_ID,
    descriptor: {
      workspaceId: TOUR_WORKSPACE_ID,
      contentMode: 'e2ee',
      activation: 'control-only',
      contentModeVersion: 1,
      genesisHash: 'ab'.repeat(32),
      cryptoOrgId: 'ab'.repeat(32),
    },
  });
  configure?.(store);
  if (surface === 'sidebar')
    store.set(docMetaCacheScopeAtom, {
      runtime: store.get(runtimeAtom)!,
      workspaceId: TOUR_WORKSPACE_ID,
      workspaceSlug: TOUR_WORKSPACE_SLUG,
      ready: sidebarReady,
    });
  const refused: string[] = [];
  const notifications: string[] = [];
  const useQuery: CloudApi['useQuery'] = (operation, args) => {
    if (
      args !== 'skip' &&
      ['inbox:listMine', 'inbox:getSharingReviewState'].includes(operation.name)
    ) {
      notifications.push(operation.name);
      return (operation.name === 'inbox:listMine' ? [] : null) as never;
    }
    if (
      store.get(runtimeAtom)?.contentMode === 'e2ee' &&
      args !== 'skip' &&
      /^(machines:|localProjects:|inbox:|github:)/.test(operation.name)
    ) {
      refused.push(operation.name);
      throw Object.assign(new Error('e2ee_control_only'), { data: { code: 'e2ee_control_only' } });
    }
    return undefined;
  };
  const platform: PlatformProvider = {
    ...TEST_CLOUD_PLATFORM,
    ...(e2eeRuntime
      ? {
          e2eeWorkspaces: {
            ...TEST_CLOUD_PLATFORM.e2eeWorkspaces,
            runtime: e2eeRuntime,
          } as PlatformProvider['e2eeWorkspaces'],
        }
      : {}),
    identity: {
      ...TEST_CLOUD_PLATFORM.identity,
      session: createStaticStore({ status: 'authenticated', user: { id: TOUR_USER_ID } }),
    },
    sessionAccess: {
      list: async () => [
        {
          machineId: 'unshared-owner-machine',
          canManage: false,
          readSharedSessionIds: ['private-history', 'archived-private'],
        },
      ],
      read: async (_workspace, machineId) => ({
        machineId,
        canManage: false,
        readSharedSessionIds: ['private-history', 'archived-private'],
      }),
      set: async () => {
        throw new Error('not-owner');
      },
      subscribe: () => () => {},
    },
    cloudApi: {
      useQuery,
      useMutation: () => async () => {
        throw new Error('Unexpected cloud write');
      },
      useAction: () => async () => {
        throw new Error('Unexpected cloud action');
      },
    },
  };
  const rootRoute = createRootRoute({ component: Outlet });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ['/chat'] }),
    routeTree: rootRoute.addChildren([
      createRoute({
        getParentRoute: () => rootRoute,
        path: '/chat',
        component: () =>
          surface === 'sidebar' ? (
            <>
              <SidebarReadAccessProbe />
              <LoroAppSidebar />
            </>
          ) : surface === 'archive' ? (
            <ArchiveView />
          ) : (
            landing
          ),
      }),
    ]),
  });
  await act(async () => {
    await router.load();
    root.render(
      <PlatformContext.Provider value={platform}>
        <Provider store={store}>
          <StableSessionContext.Provider
            value={buildTourStableSession(DEFAULT_TOUR_IDENTITY) as never}
          >
            <AuthenticatedConvexContext.Provider
              value={{ isAuthenticated: true, isLoading: false } as never}
            >
              <RouterProvider router={router} />
            </AuthenticatedConvexContext.Provider>
          </StableSessionContext.Provider>
        </Provider>
      </PlatformContext.Provider>
    );
  });
  return { store, refused, router, notifications };
}

it('shows the admitted sidebar page without a paging control during full metadata loading', async () => {
  const repo = await LoroRepo.create({});
  const own = {
    id: 'sidebar-own' as SessionId,
    title: 'Recently opened conversation',
    userId: TOUR_USER_ID,
    machineId: TOUR_MACHINE_ID,
    createdAt: '2026-11-25T00:00:00Z',
    isPinned: true,
  } as SessionMeta;
  const hidden = {
    ...own,
    id: 'sidebar-hidden' as SessionId,
    title: 'Unshared conversation',
    userId: 'another-owner',
    machineId: 'unshared-machine' as SessionMeta['machineId'],
  };
  const older = {
    ...own,
    id: 'sidebar-older' as SessionId,
    title: 'Older conversation outside the first page',
    isPinned: false,
  };
  const recent = Array.from({ length: SIDEBAR_SESSION_PAGE_SIZE - 2 }, (_, i) => ({
    ...older,
    id: `sidebar-recent-${i}` as SessionId,
    title: `Recent conversation ${i}`,
  }));
  const candidates = [own, hidden, ...recent, older];
  try {
    for (const row of candidates) await repo.upsertDocMeta(getSessionRoomId(row.id), row);
    const getDocMeta = vi.spyOn(repo, 'getDocMeta');
    const { store } = await renderLanding(
      (store) => {
        const runtime = { ...store.get(runtimeAtom)!, repo, contentMode: 'plaintext' as const };
        store.set(runtimeAtom, runtime);
        store.set(docMetaCacheReadyAtom, false);
        store.set(sessionMetaCacheAtom, {});
        store.set(taskOwnerSelectionAtom, { scope: 'team', memberIds: [] });
        store.set(workspaceContentModeAtom, {
          accountId: TOUR_USER_ID,
          workspaceId: TOUR_WORKSPACE_ID,
          workspaceSlug: TOUR_WORKSPACE_SLUG,
          descriptor: null,
        });
        saveSidebarSessionIndex(runtime, candidates, (candidate) => (candidate === older ? -1 : 0));
        expect(readSidebarSessionIndex(runtime)).toHaveLength(candidates.length);
      },
      'sidebar',
      undefined,
      undefined,
      false
    );
    expect(container.textContent).not.toContain(own.title);
    await act(async () => {
      store.set(workspaceContentModeAtom, {
        accountId: TOUR_USER_ID,
        workspaceId: TOUR_WORKSPACE_ID,
        workspaceSlug: TOUR_WORKSPACE_SLUG,
        descriptor: {
          workspaceId: TOUR_WORKSPACE_ID,
          contentMode: 'plaintext',
          contentModeVersion: 1,
        },
      });
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain(own.title);
    });
    expect(container.textContent).not.toContain(hidden.title);
    expect(container.textContent).not.toContain('Show more');
    expect(getDocMeta).not.toHaveBeenCalledWith(getSessionRoomId(older.id));
    expect(container.querySelector('[data-testid="workspace-ready"]')).toBeNull();
    expect(store.get(docMetaCacheReadyAtom)).toBe(false);
  } finally {
    localStorage.removeItem(
      SIDEBAR_SESSION_INDEX_PREFIX + JSON.stringify([TOUR_USER_ID, TOUR_WORKSPACE_ID])
    );
    await repo.destroy();
  }
});

it('shows cold-start encrypted sidebar preview after E2EE admission without touching localStorage or legacy catalogs', async () => {
  const repo = await LoroRepo.create({});
  const e2eePinned = {
    id: 'e2ee-pinned' as SessionId,
    title: 'Encrypted pinned conversation',
    userId: TOUR_USER_ID,
    machineId: TOUR_MACHINE_ID,
    createdAt: '2026-11-25T00:00:00Z',
    isPinned: true,
    lastMessageAt: 10,
  } as SessionMeta;
  const e2eeRecent = {
    ...e2eePinned,
    id: 'e2ee-recent' as SessionId,
    title: 'Encrypted recent conversation',
    isPinned: false,
    lastMessageAt: 100,
  };
  try {
    await repo.upsertDocMeta(getSessionRoomId(e2eePinned.id), e2eePinned);
    await repo.upsertDocMeta(getSessionRoomId(e2eeRecent.id), e2eeRecent);
    const { store, refused } = await renderLanding(
      (store) => {
        const runtime = { ...store.get(runtimeAtom)!, repo, contentMode: 'e2ee' as const };
        store.set(runtimeAtom, runtime);
        store.set(docMetaCacheReadyAtom, false);
        store.set(sessionMetaCacheAtom, {});
        store.set(taskOwnerSelectionAtom, { scope: 'team', memberIds: [] });
        store.set(workspaceContentModeAtom, {
          accountId: TOUR_USER_ID,
          workspaceId: TOUR_WORKSPACE_ID,
          workspaceSlug: TOUR_WORKSPACE_SLUG,
          descriptor: null,
        });
      },
      'sidebar',
      undefined,
      undefined,
      false
    );
    expect(container.textContent).not.toContain(e2eePinned.title);

    await act(async () => {
      store.set(workspaceContentModeAtom, {
        accountId: TOUR_USER_ID,
        workspaceId: TOUR_WORKSPACE_ID,
        workspaceSlug: TOUR_WORKSPACE_SLUG,
        descriptor: {
          workspaceId: TOUR_WORKSPACE_ID,
          contentMode: 'e2ee',
          contentModeVersion: 1,
        },
      });
    });

    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain(e2eePinned.title);
      expect(container.textContent).toContain(e2eeRecent.title);
    });
    expect(refused).toEqual([]);
    expect(
      Object.keys(localStorage).some(
        (key) =>
          key.startsWith(SIDEBAR_SESSION_INDEX_PREFIX) ||
          key.startsWith(ARCHIVE_SESSION_INDEX_PREFIX)
      )
    ).toBe(false);
    expect(container.querySelector('[data-testid="workspace-ready"]')).toBeNull();
  } finally {
    await repo.destroy();
  }
});

it('pages unhydrated archived sessions with validate-then-count ACL filtering, search, and scroll loadMore', async () => {
  const repo = await LoroRepo.create({});
  const unhydratedMap = new Map<string, string | null>();
  try {
    for (let i = 0; i < 5; i++) {
      const id = `arch-hidden-${i}` as SessionId;
      const roomId = getSessionRoomId(id);
      await repo.upsertDocMeta(roomId, {
        id,
        title: `Hidden archived ${i}`,
        userId: 'foreign-user',
        machineId: 'foreign-machine' as SessionMeta['machineId'],
        createdAt: '2026-11-25T00:00:00Z',
        lastMessageAt: 100_000 + i,
        isArchived: true,
      });
      unhydratedMap.set(roomId, 'foreign-user');
    }

    const totalVisible = ARCHIVE_SESSION_PAGE_SIZE + 12;
    for (let i = 0; i < totalVisible; i++) {
      const id = `arch-visible-${String(i).padStart(3, '0')}` as SessionId;
      const roomId = getSessionRoomId(id);
      await repo.upsertDocMeta(roomId, {
        id,
        title: i === 0 ? 'Oldest unique needle archive' : `Visible archived ${i}`,
        userId: TOUR_USER_ID,
        machineId: TOUR_MACHINE_ID,
        createdAt: '2026-11-25T00:00:00Z',
        lastMessageAt: 1_000 + i,
        isArchived: true,
      });
      unhydratedMap.set(roomId, TOUR_USER_ID);
    }

    const getDocMeta = vi.spyOn(repo, 'getDocMeta');
    await renderLanding(
      (store) => {
        const runtime = {
          ...store.get(runtimeAtom)!,
          repo,
          contentMode: 'e2ee' as const,
          readSessionOperationTargets: (target: SessionId, kind: Parameters<typeof readSessionOperationTargets>[2]) =>
            readSessionOperationTargets(repo, target, kind),
        };
        store.set(runtimeAtom, runtime);
        store.set(sessionMetaCacheAtom, {});
        store.set(unhydratedArchivedRoomsAtom, unhydratedMap);
        store.set(archiveScopeAtom, 'team');
      },
      'archive'
    );

    const newestVisibleTitle = `Visible archived ${totalVisible - 1}`;
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain(newestVisibleTitle);
    });
    expect(container.textContent).not.toContain('Hidden archived 0');
    expect(getDocMeta).not.toHaveBeenCalledWith(getSessionRoomId('arch-visible-000' as SessionId));

    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(searchInput).not.toBeNull();
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      nativeSetter.call(searchInput, 'unique needle');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain('Oldest unique needle archive');
    });
    expect(container.textContent).not.toContain(newestVisibleTitle);

    await act(async () => {
      nativeSetter.call(searchInput, '');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain(newestVisibleTitle);
    });
    expect(
      Object.keys(localStorage).some((key) => key.startsWith(ARCHIVE_SESSION_INDEX_PREFIX))
    ).toBe(false);
  } finally {
    await repo.destroy();
  }
});

it('renders encrypted chat with its own Inbox while legacy machine, project and GitHub catalogs stay closed', async () => {
  const { refused, notifications } = await renderLanding();
  expect(refused).toEqual([]);
  expect(new Set(notifications)).toEqual(
    new Set(['inbox:listMine', 'inbox:getSharingReviewState'])
  );
  expect(container.querySelector('textarea[aria-label="New chat"]')).not.toBeNull();
});

// Derived from the independent review probe; only the mobile view leaf is replaced.
// The controller, action hook, writer, target discovery and LoroRepo are real.
it.each(['Archive', 'Restore', 'Delete', 'Pin'])(
  'mobile %s applies only permitted read preferences to shared history',
  async (operation) => {
    mobile.enabled = true;
    const repo = await LoroRepo.create({});
    const id = 'private-history' as SessionId;
    const meta = {
      id,
      machineId: 'unshared-owner-machine',
      userId: 'different-owner',
      title: 'Synthetic history',
      isArchived: operation === 'Restore' || operation === 'Delete',
      cliType: 'builtin',
      agentType: 'codex',
      createdAt: '2026-10-01T00:00:00Z',
    } as SessionMeta;
    const child = { ...meta, id: 'history-child' as SessionId, parentSessionId: id };
    await repo.upsertDocMeta(getSessionRoomId(id), meta);
    await repo.upsertDocMeta(getSessionRoomId(child.id), child);
    try {
      const { refused } = await renderLanding((store) => {
        store.set(sessionMetaCacheAtom, {
          [getSessionRoomId(id)]: meta,
          [getSessionRoomId(child.id)]: child,
        });
        store.set(runtimeAtom, {
          ...store.get(runtimeAtom)!,
          repo,
          writer: createDirectWorkspaceWriter({ repo } as never),
          releaseSessionStore: async () => {},
          readSessionOperationTargets: (target, kind) =>
            readSessionOperationTargets(repo, target, kind),
        });
      });
      expect(refused).toEqual([]);
      if (operation === 'Restore' || operation === 'Delete')
        await act(async () =>
          [...container.querySelectorAll('button')]
            .find((button) => button.textContent === 'Show archive')!
            .click()
        );
      expect(container.querySelector('output')?.textContent).toContain(id);
      await act(async () =>
        [...container.querySelectorAll('button')]
          .find((button) => button.textContent === `${operation} history`)!
          .click()
      );
      for (const original of [meta, child]) {
        const entry = await repo.getDocMeta(getSessionRoomId(original.id));
        expect.soft(isLoroRepoDocDeleted(entry)).toBe(false);
        expect.soft(entry?.meta).toEqual(
          operation === 'Pin' && original.id === id
            ? // Pinning also records the pin position (specs/pinned-session-sections.md).
              { ...original, isPinned: true, orderKey: expect.stringMatching(/^[0-9A-F]+$/) }
            : original
        );
      }
    } finally {
      await repo.destroy();
    }
  }
);

it('desktop archive leaves history-only sessions and children intact when permanent delete is invoked', async () => {
  const repo = await LoroRepo.create({});
  const meta = {
    id: 'archived-private' as SessionId,
    machineId: 'unshared-owner-machine',
    userId: 'different-owner',
    title: 'Synthetic archived history',
    isArchived: true,
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: '2026-10-01T00:00:00Z',
  } as SessionMeta;
  const child = { ...meta, id: 'archived-child' as SessionId, parentSessionId: meta.id };
  for (const entry of [meta, child]) await repo.upsertDocMeta(getSessionRoomId(entry.id), entry);
  try {
    await renderLanding((store) => {
      store.set(archiveScopeAtom, 'team');
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(meta.id)]: meta,
        [getSessionRoomId(child.id)]: child,
      });
      store.set(runtimeAtom, {
        ...store.get(runtimeAtom)!,
        repo,
        writer: createDirectWorkspaceWriter({ repo } as never),
        releaseSessionStore: async () => {},
        readSessionOperationTargets: (target, kind) =>
          readSessionOperationTargets(repo, target, kind),
      });
    }, 'archive');
    expect(container.textContent).toContain('Synthetic archived history');
    const remove = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete permanently"]'
    );
    expect(remove).not.toBeNull();
    await act(async () => remove!.click());
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    for (const original of [meta, child])
      expect((await repo.getDocMeta(getSessionRoomId(original.id)))?.meta).toEqual(original);
  } finally {
    await repo.destroy();
  }
});

it('desktop sidebar read-only pin and unread actions reach the checked preference writer', async () => {
  const repo = await LoroRepo.create({});
  const id = 'private-history' as SessionId;
  const meta = {
    id,
    machineId: 'unshared-owner-machine',
    userId: 'different-owner',
    title: 'Shared sidebar history',
    lastMessageAt: 100,
    lastReadAt: 100,
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: '2026-10-01T00:00:00Z',
  } as SessionMeta;
  await repo.upsertDocMeta(getSessionRoomId(id), meta);
  const writer = createDirectWorkspaceWriter({ repo } as never);
  try {
    await renderLanding((store) => {
      store.set(chatScopeAtom, 'team');
      store.set(sessionMetaCacheAtom, { [getSessionRoomId(id)]: meta });
      store.set(runtimeAtom, {
        ...store.get(runtimeAtom)!,
        repo,
        writer,
        releaseSessionStore: async () => {},
        readSessionOperationTargets: (target, kind) =>
          readSessionOperationTargets(repo, target, kind),
      });
    }, 'sidebar');
    expect(container.querySelector('[data-read-only-ids]')?.textContent).toContain(id);
    for (const label of ['Pin Session', 'Mark as unread']) {
      const row = container.querySelector(
        '[data-sidebar-session-id="private-history"], [data-sidebar-updated-id="private-history"]'
      );
      expect(row).not.toBeNull();
      await act(async () =>
        row!.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: 10,
            clientY: 10,
          })
        )
      );
      const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      expect(items.some((item) => /Rename|Archive|Delete/.test(item.textContent ?? ''))).toBe(
        false
      );
      const action = items.find((item) => item.textContent === label);
      expect(action).toBeDefined();
      await act(async () => action!.click());
    }
    expect((await repo.getDocMeta(getSessionRoomId(id)))?.meta).toMatchObject({
      title: meta.title,
      isPinned: true,
      lastReadAt: 99,
    });
  } finally {
    await repo.destroy();
  }
});

const PAGE_DRAFT_KEY = buildChatLandingDraftKey(TOUR_USER_ID, TOUR_WORKSPACE_SLUG);
const SURFACE_DRAFT_KEY = buildChatLandingSurfaceDraftKey(
  TOUR_USER_ID,
  'today-convert',
  TOUR_WORKSPACE_SLUG
);
const RESERVED_ID = 'today-convert-reserved' as SessionId;

/**
 * The real controller embedded as Today's "Convert to task" landing, over the
 * encrypted runtime above, whose writer is real except for `appendSessionTurn`,
 * which the test makes accept or reject.
 */
async function renderEmbeddedLanding(
  appendSessionTurn: WorkspaceWriter['appendSessionTurn'],
  seed?: (store: ReturnType<typeof createTourStore>) => void,
  host?: (accepted: SessionId[]) => ReactNode
) {
  const repo = await LoroRepo.create({});
  const accepted: SessionId[] = [];
  const pending: boolean[] = [];
  const rendered = await renderLanding(
    (store) => {
      store.set(runtimeAtom, {
        ...store.get(runtimeAtom)!,
        repo,
        writer: { ...createDirectWorkspaceWriter({ repo } as never), appendSessionTurn },
        sendResources: createSessionSendResources({
          acquire: async () => ({ getState: () => ({}), setState: () => {} }) as never,
          releaseRef: () => {},
        }),
        ensureDocStream: async () => {},
        requestSessionDispatchTurn: async () => {},
        // The owner machine's signed intent, which an encrypted first turn carries.
        prepareEncryptedDispatch: async () => ({ original: { e2eeIntent: 'signed-intent' } }),
      } as never);
      store.set(chatLandingSessionStateAtomFamily(PAGE_DRAFT_KEY), {
        prompt: 'page draft stays',
        pastedTextDrafts: [],
        mentionRanges: [],
      });
      store.set(chatLandingDraftSessionIdAtomFamily(PAGE_DRAFT_KEY), 'page-reserved' as SessionId);
      store.set(chatLandingSessionStateAtomFamily(SURFACE_DRAFT_KEY), {
        prompt: 'Ship the outline',
        pastedTextDrafts: [],
        mentionRanges: [],
      });
      store.set(chatLandingDraftSessionIdAtomFamily(SURFACE_DRAFT_KEY), RESERVED_ID);
      // The user's own machine, so the encrypted index lists it.
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(TOUR_MACHINE_ID)]: {
          ...buildTourMachine(DEFAULT_TOUR_IDENTITY),
          ownerUserId: TOUR_USER_ID,
        },
      });
      // The dialog starts from the page's last new-chat choice.
      writeChatLandingDefaults(TOUR_WORKSPACE_ID, {
        contextType: 'chat',
        agentId: TOUR_AGENT_CONFIG_ID,
        machineId: TOUR_MACHINE_ID,
      });
      seed?.(store);
    },
    'chat',
    host?.(accepted) ?? (
      <ChatLanding
        workspaceSlug={TOUR_WORKSPACE_SLUG}
        embedding={{
          surface: 'today-convert',
          onSessionAccepted: ({ sessionId }) => accepted.push(sessionId),
          onPendingChange: (next) => pending.push(next),
        }}
      />
    )
  );
  const send = async () => {
    const button = document.querySelector<HTMLButtonElement>('[data-testid="composer-send"]')!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
  };
  const expectPageDraftUntouched = () => {
    expect(rendered.store.get(chatLandingSessionStateAtomFamily(PAGE_DRAFT_KEY)).prompt).toBe(
      'page draft stays'
    );
    expect(rendered.store.get(chatLandingDraftSessionIdAtomFamily(PAGE_DRAFT_KEY))).toBe(
      'page-reserved'
    );
  };
  return { ...rendered, repo, accepted, pending, send, expectPageDraftUntouched };
}

it('an embedded landing hands the accepted session to its host instead of navigating', async () => {
  const turns: SessionId[] = [];
  const landing = await renderEmbeddedLanding(async (sessionId) => {
    turns.push(sessionId as SessionId);
  });
  try {
    const prompt = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="New chat"]')!;
    expect(prompt.closest('[data-layout]')?.getAttribute('data-layout')).toBe('dialog');
    expect(prompt.id).toBe('today-convert-prompt');
    expect(prompt.value).toBe('Ship the outline');

    await landing.send();
    expect(container.querySelector('[data-composer-status]')?.textContent).toBe('');

    expect(landing.accepted).toEqual([RESERVED_ID]);
    expect(turns).toEqual([RESERVED_ID]);
    expect((await landing.repo.getDocMeta(getSessionRoomId(RESERVED_ID)))?.meta).toMatchObject({
      id: RESERVED_ID,
      title: 'Ship the outline',
    });
    expect(landing.router.state.location.pathname).toBe('/chat');
    expect(landing.pending).toContain(true);
    expect(landing.pending.at(-1)).toBe(false);
    expect(landing.store.get(chatLandingSessionStateAtomFamily(SURFACE_DRAFT_KEY)).prompt).toBe('');
    landing.expectPageDraftUntouched();
  } finally {
    await landing.repo.destroy();
  }
});

it('the Convert-to-task dialog includes parent nodes by default and switches them while the prompt is unedited', async () => {
  const landing = await renderEmbeddedLanding(
    async () => {},
    undefined,
    () => (
      <TodayConvertDialog
        open
        prompt={'Write the guide'}
        promptWithAncestors={'- Launch\n  - Write the guide'}
        onAccepted={() => {}}
        onOpenChange={() => {}}
      />
    )
  );
  try {
    const dialog = document.querySelector('[data-testid="today-convert-dialog"]')!;
    const prompt = () => dialog.querySelector<HTMLTextAreaElement>('#today-convert-prompt')!.value;
    const box = () =>
      dialog.querySelector<HTMLElement>(
        '[data-testid="today-convert-ancestors"] [role="checkbox"]'
      )!;
    expect(prompt()).toBe('- Launch\n  - Write the guide');
    expect(box().getAttribute('aria-checked')).toBe('true');
    await act(async () => box().click());
    expect(prompt()).toBe('Write the guide');
    expect(box().getAttribute('aria-checked')).toBe('false');
    await act(async () => box().click());
    expect(prompt()).toBe('- Launch\n  - Write the guide');
    await act(async () => {
      landing.store.set(chatLandingSessionStateAtomFamily(SURFACE_DRAFT_KEY), (previous) => ({
        ...previous,
        prompt: 'my own words',
      }));
    });
    expect(box().hasAttribute('data-disabled')).toBe(true);
    expect(dialog.textContent).toContain('Prompt edited');
  } finally {
    await landing.repo.destroy();
  }
});

it('a rejected embedded start keeps the dialog draft and reports nothing to the host', async () => {
  const attempts: SessionId[] = [];
  const landing = await renderEmbeddedLanding(async (sessionId) => {
    attempts.push(sessionId as SessionId);
    throw new Error('Workspace storage unavailable');
  });
  try {
    await landing.send();

    expect(attempts).toEqual([RESERVED_ID]);
    expect(landing.accepted).toEqual([]);
    const prompt = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="New chat"]')!;
    expect(prompt.value).toBe('Ship the outline');
    expect(landing.store.get(chatLandingDraftSessionIdAtomFamily(SURFACE_DRAFT_KEY))).toBe(
      RESERVED_ID
    );
    expect(landing.router.state.location.pathname).toBe('/chat');
    landing.expectPageDraftUntouched();
  } finally {
    await landing.repo.destroy();
  }
});

it('unmounting an embedded landing releases its attachments and draft, not the page draft', async () => {
  const revoked: string[] = [];
  const previousRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
  const imageUpload = new AbortController();
  const fileUpload = new AbortController();
  const landing = await renderEmbeddedLanding(
    async () => {},
    (store) => {
      store.set(chatLandingPendingImagesAtomFamily(SURFACE_DRAFT_KEY), [
        {
          localId: 'image-1',
          previewUrl: 'blob:today-convert/1',
          file: new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' }),
          status: 'uploading',
          progress: 0.5,
          abort: imageUpload,
        },
      ]);
      store.set(chatLandingPendingFilesAtomFamily(SURFACE_DRAFT_KEY), [
        {
          localId: 'file-1',
          file: new File([new Uint8Array([2])], 'notes.txt', { type: 'text/plain' }),
          status: 'uploading',
          progress: 0.5,
          abort: fileUpload,
        },
      ]);
    }
  );
  try {
    await act(async () => root.unmount());
    root = createRoot(container);

    expect(revoked).toEqual(['blob:today-convert/1']);
    expect(imageUpload.signal.aborted).toBe(true);
    expect(fileUpload.signal.aborted).toBe(true);
    expect(landing.store.get(chatLandingPendingImagesAtomFamily(SURFACE_DRAFT_KEY))).toEqual([]);
    expect(landing.store.get(chatLandingPendingFilesAtomFamily(SURFACE_DRAFT_KEY))).toEqual([]);
    expect(landing.store.get(chatLandingDraftSessionIdAtomFamily(SURFACE_DRAFT_KEY))).toBeNull();
    expect(landing.store.get(chatLandingSessionStateAtomFamily(SURFACE_DRAFT_KEY)).prompt).toBe('');
    landing.expectPageDraftUntouched();
  } finally {
    URL.revokeObjectURL = previousRevoke;
    await landing.repo.destroy();
  }
});

it('the Convert-to-task dialog seeds its draft, holds while sending and closes on acceptance', async () => {
  let releaseWrite!: () => void;
  const written: SessionId[] = [];
  const openChanges: boolean[] = [];
  const landing = await renderEmbeddedLanding(
    async (sessionId) => {
      written.push(sessionId as SessionId);
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
    },
    undefined,
    (accepted) => (
      <TodayConvertDialog
        open
        prompt={'Plan the launch\n  Draft the notes'}
        onAccepted={(sessionId) => accepted.push(sessionId)}
        onOpenChange={(open) => openChanges.push(open)}
      />
    )
  );
  const escape = async (isComposing: boolean) => {
    await act(async () => {
      document
        .querySelector('#today-convert-prompt')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing }));
    });
  };
  try {
    const dialog = document.querySelector('[data-testid="today-convert-dialog"]')!;
    expect(dialog.textContent).toContain('Convert to task');
    const prompt = dialog.querySelector<HTMLTextAreaElement>('#today-convert-prompt')!;
    // The node's text replaces whatever the dialog last held; the page draft is not it.
    expect(prompt.value).toBe('Plan the launch\n  Draft the notes');

    // The dialog names its action and offers Cancel beside it.
    const cancel = dialog.querySelector<HTMLButtonElement>('[data-testid="composer-cancel"]')!;
    expect(dialog.querySelector('[data-testid="composer-send"]')?.textContent).toBe('Start task');

    await escape(true);
    expect(openChanges).toEqual([]);
    await escape(false);
    expect(openChanges).toEqual([false]);
    openChanges.length = 0;
    await act(async () => cancel.click());
    expect(openChanges).toEqual([false]);
    openChanges.length = 0;

    await landing.send();
    expect(written).toHaveLength(1);
    await escape(false);
    expect(cancel.disabled).toBe(true);
    // Even a Cancel that reaches the host mid-send cannot release the draft.
    await act(async () => cancel.click());
    expect(openChanges).toEqual([]);

    await act(async () => releaseWrite());
    expect(landing.accepted).toEqual(written);
    expect(openChanges).toEqual([false]);
    expect(landing.router.state.location.pathname).toBe('/chat');
    landing.expectPageDraftUntouched();
  } finally {
    await landing.repo.destroy();
  }
});

it('on a phone, Convert to task opens the new-chat page as a sheet and takes over the open keyboard', async () => {
  mobile.enabled = true;
  const row = document.createElement('div');
  row.setAttribute('contenteditable', 'true');
  row.tabIndex = 0;
  document.body.append(row);
  row.focus();
  const focused: string[] = [];
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  focus.mockImplementation(function (this: HTMLElement) {
    focused.push(this.id || this.tagName);
  });
  const presented: string[][] = [];
  const openChanges: boolean[] = [];
  const landing = await renderEmbeddedLanding(
    async () => {},
    undefined,
    (accepted) => (
      <TodayMobileContext.Provider value>
        <TodayConvertDialog
          open
          prompt={'Write the guide'}
          promptWithAncestors={'- Launch\n  - Write the guide'}
          onAccepted={(sessionId) => accepted.push(sessionId)}
          onOpenChange={(open) => openChanges.push(open)}
          onPresented={() => presented.push([...focused])}
        />
      </TodayMobileContext.Provider>
    )
  );
  try {
    const sheet = document.querySelector('[data-testid="today-convert-dialog"]')!;
    expect(sheet.querySelector('[data-layout]')).toBeNull();
    expect(sheet.querySelector('[aria-label="Machine"]')).not.toBeNull();
    expect(sheet.textContent).toContain('Convert to task');
    expect(sheet.querySelector('[data-testid="today-convert-ancestors"]')).not.toBeNull();
    const prompt = sheet.querySelector<HTMLElement>('#today-convert-prompt')!;
    expect(prompt).not.toBeNull();
    expect(landing.store.get(chatLandingSessionStateAtomFamily(SURFACE_DRAFT_KEY)).prompt).toBe(
      '- Launch\n  - Write the guide'
    );
    expect(prompt.textContent).toContain('Write the guide');
    expect(presented).toEqual([['today-convert-prompt']]);

    await act(async () => sheet.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
    expect(openChanges).toEqual([false]);
    openChanges.length = 0;

    await landing.send();
    expect(landing.accepted).toEqual([RESERVED_ID]);
    expect(openChanges).toEqual([false]);
    expect(landing.router.state.location.pathname).toBe('/chat');
    landing.expectPageDraftUntouched();
  } finally {
    focus.mockRestore();
    row.remove();
    await landing.repo.destroy();
  }
});

it('routes Add machine in an E2EE workspace to E2EE remote machine pairing and preserves in-progress state across close/reopen', async () => {
  const createMachinePairingSpy = vi.spyOn(cliApiKey, 'createMachinePairing');
  const beginCalls: string[] = [];
  const e2eeRuntime = {
    beginRemoteMachinePairing: async (workspaceId: string) => {
      beginCalls.push(workspaceId);
      return {
        pairingSessionId: 'pair-1',
        command: 'lody join --synthetic-e2ee-token',
      };
    },
    inspectRemoteMachinePairing: async () => ({
      pairingSessionId: 'pair-1',
      status: 'pending' as const,
    }),
    approveRemoteMachinePairing: async () => {},
    cancelRemoteMachinePairing: async () => {},
  } as unknown as E2eeWorkspaceRuntime;

  try {
    await renderLanding(
      (store) => {
        store.set(runtimeInitializingAtom, false);
        store.set(docMetaCacheReadyAtom, true);
        store.set(localProbeAttemptedAtom, true);
        store.set(docMetaCacheScopeAtom, {
          runtime: store.get(runtimeAtom)!,
          workspaceId: TOUR_WORKSPACE_ID,
          workspaceSlug: TOUR_WORKSPACE_SLUG,
          ready: true,
        });
      },
      'chat',
      undefined,
      e2eeRuntime
    );
    const openAddMachine = async () => {
      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="chat-machine-trigger"]'
      )!;
      expect(trigger.disabled).toBe(false);
      await act(async () => trigger.click());
      const addItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (item) => item.textContent?.includes('Add machine')
      );
      expect(addItem).toBeDefined();
      await act(async () => addItem!.click());
    };

    await openAddMachine();
    expect(createMachinePairingSpy).not.toHaveBeenCalled();

    const dialog = () =>
      document.querySelector<HTMLElement>('[data-testid="e2ee-remote-machine-pairing-dialog"]');
    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain('Remote machine pairing');

    const createButton = [...dialog()!.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'Create connection command'
    );
    expect(createButton).toBeDefined();
    await act(async () => createButton!.click());

    expect(beginCalls).toEqual([TOUR_WORKSPACE_ID]);
    expect(createMachinePairingSpy).not.toHaveBeenCalled();
    expect(dialog()!.querySelector('[aria-label="One-time connection command"]')?.textContent).toBe(
      'lody join --synthetic-e2ee-token'
    );

    const closeButton = dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    expect(closeButton).not.toBeNull();
    await act(async () => closeButton!.click());
    expect(dialog()).toBeNull();

    await openAddMachine();
    expect(dialog()).not.toBeNull();
    expect(dialog()!.querySelector('[aria-label="One-time connection command"]')?.textContent).toBe(
      'lody join --synthetic-e2ee-token'
    );
    expect(createMachinePairingSpy).not.toHaveBeenCalled();
  } finally {
    createMachinePairingSpy.mockRestore();
  }
});

it('omits Add machine in an E2EE workspace when the platform runtime lacks remote machine pairing', async () => {
  const createMachinePairingSpy = vi.spyOn(cliApiKey, 'createMachinePairing');
  const partialRuntime = {
    beginRemoteMachinePairing: async () => ({
      pairingSessionId: 'unused',
      command: 'unused',
    }),
  } as unknown as E2eeWorkspaceRuntime;
  try {
    await renderLanding(
      (store) => {
        store.set(runtimeInitializingAtom, false);
        store.set(docMetaCacheReadyAtom, true);
        store.set(localProbeAttemptedAtom, true);
        store.set(localProbeResultAtom, {
          ok: true,
          machineId: TOUR_MACHINE_ID,
          workspaceId: TOUR_WORKSPACE_ID,
        });
        store.set(machineMetaCacheAtom, {
          [getMachineRoomId(TOUR_MACHINE_ID)]: {
            ...buildTourMachine(DEFAULT_TOUR_IDENTITY),
            ownerUserId: TOUR_USER_ID,
          },
        });
      },
      'chat',
      undefined,
      partialRuntime
    );

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-machine-trigger"]'
    )!;
    expect(trigger.disabled).toBe(false);
    await act(async () => trigger.click());

    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.length).toBeGreaterThan(0);
    expect(items.some((item) => item.textContent?.includes('Add machine'))).toBe(false);
    expect(createMachinePairingSpy).not.toHaveBeenCalled();
  } finally {
    createMachinePairingSpy.mockRestore();
  }
});

it('mounts E2eeRemoteMachinePairingDialog in mobile home so mobile E2EE onboarding opens it', async () => {
  mobile.enabled = true;
  const e2eeRuntime = {
    beginRemoteMachinePairing: async () => ({
      pairingSessionId: 'pair-mobile',
      command: 'lody join --mobile-e2ee',
    }),
    inspectRemoteMachinePairing: async () => ({
      pairingSessionId: 'pair-mobile',
      status: 'pending' as const,
    }),
    approveRemoteMachinePairing: async () => {},
    cancelRemoteMachinePairing: async () => {},
  } as unknown as E2eeWorkspaceRuntime;

  await renderLanding(undefined, 'chat', undefined, e2eeRuntime);
  const connectButton = container.querySelector<HTMLButtonElement>(
    '[data-testid="mobile-onboarding-connect"]'
  );
  expect(connectButton).not.toBeNull();
  await act(async () => connectButton!.click());

  const dialog = document.querySelector<HTMLElement>(
    '[data-testid="e2ee-remote-machine-pairing-dialog"]'
  );
  expect(dialog).not.toBeNull();
  expect(dialog!.textContent).toContain('Remote machine pairing');
});
