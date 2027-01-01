// @vitest-environment jsdom
import { toastManager } from '../src/lib/toast';
import { useVisibleSessionMetas } from '../src/hooks/use-visible-session-metas';
import { act, Profiler, useState, type ReactNode } from 'react';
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
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { TEST_CLOUD_PLATFORM } from './test-platform';
import {
  createTourStore,
  DEFAULT_TOUR_IDENTITY,
  TOUR_USER_ID,
  TOUR_WORKSPACE_ID,
  TOUR_WORKSPACE_SLUG,
  buildTourStableSession,
  TOUR_AGENT_CONFIG_ID,
  TOUR_LOCAL_PROJECT_ID,
  TOUR_MACHINE_ID,
  buildTourMachine,
  buildTourAgentConfig,
} from '../src/components/onboarding/tour/tour-fixtures';
import { runtimeAtom } from '../src/atoms/runtime';
import { runtimeInitializingAtom } from '../src/atoms/control-connection';
import { localProbeAttemptedAtom, localProbeResultAtom } from '../src/atoms/local-probe';
import {
  agentConfigMetaCacheAtom,
  docMetaCacheReadyAtom,
  docMetaCacheScopeAtom,
  machineMetaCacheAtom,
  sessionMetaCacheAtom,
} from '../src/atoms/doc-meta';
import {
  setCanonicalWorkspaceTransportProvider,
  type CanonicalWorkspaceCommandTransport,
} from '../src/providers/canonical-app-server-registry';
import type { CanonicalNavigationTransport } from '../src/hooks/use-navigation-view';
import { LoroRepo } from 'loro-repo';
import {
  getLodyDesktopForegroundPresenceKey,
  getLodyMachinePresenceKey,
  getLodySessionPresenceKey,
  getMachineRoomId,
  SESSION_HISTORY_PROTOCOL_VERSION,
  getAgentConfigRoomId,
  getServerNow,
  type LodyPresenceInstanceId,
  type LodyPresenceStateMap,
  type AgentConfigId,
  getSessionRoomId,
  readSessionOperationTargets,
  isLoroRepoDocDeleted,
  type SessionMeta,
  type MachineId,
  type SessionId,
} from '@lody/shared';
import { createDirectWorkspaceWriter } from '../src/providers/workspace-writer-impl';
import type { MobileHomeScreenProps } from '../src/components/mobile/mobile-home-screen';
import * as landingView from '../src/components/chat/chat-landing-view';
import { composerIn } from './composer-test-utils';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { AuthenticatedConvexContext } from '../src/hooks/use-authenticated-convex';
import { StableSessionContext } from '../src/hooks/useStableSession';
import { initI18n } from '../src/i18n';
import {
  buildChatLandingDraftKey,
  firstChatIntentAtom,
  buildChatLandingSurfaceDraftKey,
  chatLandingDraftSessionIdAtomFamily,
  chatLandingPendingFilesAtomFamily,
  chatLandingPendingImagesAtomFamily,
} from '../src/atoms/chat-landing-draft';
import { chatLandingSessionStateAtomFamily } from '../src/atoms/local-storage-cache';
import { createSessionSendResources } from '../src/lib/session-send-resources';
import { createPendingSessionSends } from '../src/lib/session-pending-sends';
import {
  readChatLandingDefaults,
  writeChatLandingDefaults,
} from '../src/lib/chat-landing-defaults';
import type { WorkspaceWriter } from '../src/providers/workspace-writer';

vi.hoisted(() => {
  document.queryCommandSupported = () => false;
});
// Like the real hook, the organization keeps its identity between renders.
const organization = vi.hoisted(() => ({
  activeOrganization: { id: 'onboarding-tour-workspace', slug: 'your-workspace', members: [] },
  organizations: [
    { id: 'onboarding-tour-workspace', slug: 'your-workspace', name: 'Synthetic workspace' },
  ],
  switchOrganization: async () => {},
}));
vi.mock('../src/hooks/useOrganization', () => ({ useOrganization: () => organization }));
/**
 * Sidebar row renders observed through React's devtools hook: a row rendered in a
 * commit when its fiber was reworked (not carried over) and its function ran.
 * Vite 6 can suffix a memoized function with a number to distinguish the outer binding.
 */
const sidebarRowRenders = vi.hoisted(() => {
  const rowName = /^(?:UpdatedItemRow|SessionGroupRow)\d*$/;
  type Fiber = {
    type: unknown;
    flags: number;
    memoizedProps: Record<string, any>;
    child: Fiber | null;
    sibling: Fiber | null;
  };
  let previous = new Set<Fiber>();
  const ids: string[] = [];
  const PERFORMED_WORK = 1;
  (globalThis as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    isDisabled: false,
    renderers: new Map(),
    inject: () => 1,
    checkDCE: () => {},
    onScheduleFiberRoot: () => {},
    onCommitFiberUnmount: () => {},
    onPostCommitFiberRoot: () => {},
    onCommitFiberRoot: (_id: number, root: { current: Fiber }) => {
      const seen = new Set<Fiber>();
      const stack: Fiber[] = [root.current];
      while (stack.length > 0) {
        const fiber = stack.pop()!;
        if (typeof fiber.type === 'function' && rowName.test(fiber.type.name)) {
          seen.add(fiber);
          if (!previous.has(fiber) && fiber.flags & PERFORMED_WORK)
            ids.push(fiber.memoizedProps.item?.id ?? fiber.memoizedProps.node?.item?.sessionId);
        }
        if (fiber.child) stack.push(fiber.child);
        if (fiber.sibling) stack.push(fiber.sibling);
      }
      previous = seen;
    },
  };
  return {
    take: () => ids.splice(0).sort(),
  };
});
vi.mock('../src/providers/convex-provider', async (original) => ({
  ...(await original<object>()),
  useAuthClient: () => ({ useActiveOrganization: () => ({ data: null }) }),
}));
// The view leaf is replaced by its controlled contract: the prompt, submit and Cancel.
vi.mock('../src/components/chat/chat-landing-view', () => ({
  ChatLandingView: (props: landingView.ChatLandingViewProps) => (
    <div data-layout={props.layout ?? 'page'}>
      {props.topSelector}
      <textarea
        aria-label="New chat"
        placeholder={props.compactPlaceholderName ?? undefined}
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
import { MachinePairingHost } from '../src/components/chat/use-machine-pairing-flow';
import * as cliApiKey from '../src/lib/cli-api-key';
import { TodayConvertDialog } from '../src/components/today/today-convert-dialog';
import { TodayMobileContext } from '../src/components/today/outline.stylex';
import { ArchiveView } from '../src/components/archive/archive-view';
import { LoroAppSidebar } from '../src/components/loro-app-sidebar';
import { FocusScope } from '../src/ui/focus-scope';
import {
  archiveScopeAtom,
  chatScopeAtom,
  sidebarOrganizeModeAtom,
} from '../src/atoms/sidebar-state';
import {
  sessionLiveStatusesAtom,
  setLodyPresenceNowMsAtom,
  setLodyPresenceStatesAtom,
} from '../src/atoms/presence';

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

let sidebarCommits = 0;
function SidebarReadAccessProbe() {
  const access = useVisibleSessionMetas();
  return <output data-read-only-ids>{JSON.stringify([...access.historyOnlySessionIds])}</output>;
}

/** Chat landing plus the workspace-level host that owns the Connect machine dialog. */
const landingWithPairingHost = () => (
  <>
    <ChatLanding workspaceSlug={TOUR_WORKSPACE_SLUG} />
    <MachinePairingHost />
  </>
);

async function renderLanding(
  configure?: (store: ReturnType<typeof createTourStore>) => void,
  surface: 'chat' | 'archive' | 'sidebar' = 'chat',
  landing: ReactNode = <ChatLanding workspaceSlug={TOUR_WORKSPACE_SLUG} />,
  e2eeRuntime?: Partial<E2eeWorkspaceRuntime>
) {
  const store = createTourStore(DEFAULT_TOUR_IDENTITY);
  store.set(runtimeAtom, {
    ...store.get(runtimeAtom)!,
    contentMode: 'e2ee',
    accountId: TOUR_USER_ID,
    setEagerSyncVisibleSessionIds: () => {},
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
      ready: true,
    });
  const refused: string[] = [];
  const notifications: string[] = [];
  const isE2eeControlOnly = store.get(workspaceContentModeAtom)?.descriptor.contentMode === 'e2ee';
  const useQuery: CloudApi['useQuery'] = (operation, args) => {
    if (
      args !== 'skip' &&
      ['inbox:listMine', 'inbox:getSharingReviewState'].includes(operation.name)
    ) {
      notifications.push(operation.name);
      return (operation.name === 'inbox:listMine' ? [] : null) as never;
    }
    if (
      isE2eeControlOnly &&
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
      list: async () =>
        isE2eeControlOnly
          ? [
              {
                machineId: 'unshared-owner-machine',
                canManage: false,
                readSharedSessionIds: ['private-history', 'archived-private'],
              },
            ]
          : [
              {
                machineId: TOUR_MACHINE_ID,
                canManage: true,
                readSharedSessionIds: [],
              },
            ],
      read: async (_workspace, machineId) => ({
        machineId,
        canManage: !isE2eeControlOnly && machineId === TOUR_MACHINE_ID,
        readSharedSessionIds: isE2eeControlOnly ? ['private-history', 'archived-private'] : [],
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
              <Profiler id="sidebar" onRender={() => sidebarCommits++}>
                <LoroAppSidebar />
              </Profiler>
              <FocusScope id="workspace-content">
                <button type="button" data-content-focus-target>
                  Content
                </button>
              </FocusScope>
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

it('desktop archive offers no permanent delete for a history-only session of another member', async () => {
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
    expect(container.querySelector('button[aria-label="Delete permanently"]')).toBeNull();
    for (const original of [meta, child])
      expect((await repo.getDocMeta(getSessionRoomId(original.id)))?.meta).toEqual(original);
  } finally {
    await repo.destroy();
  }
});

it('canonical plaintext cloud archive restores roost and legacy loro sessions and keeps multi-select state', async () => {
  const repo = await LoroRepo.create({});
  const roostMeta = {
    id: 'arch-roost' as SessionId,
    machineId: TOUR_MACHINE_ID,
    userId: TOUR_USER_ID,
    title: 'Archived Roost Chat',
    isArchived: true,
    historyBackend: 'roost',
    cliType: 'builtin',
    agentType: 'codex',
    lastMessageAt: 2_000,
    createdAt: '2026-10-01T00:00:00Z',
  } as SessionMeta;
  const loroMeta = {
    id: 'arch-loro' as SessionId,
    machineId: TOUR_MACHINE_ID,
    userId: TOUR_USER_ID,
    title: 'Archived Legacy Loro Chat',
    isArchived: true,
    historyBackend: 'loro',
    cliType: 'builtin',
    agentType: 'codex',
    lastMessageAt: 1_000,
    createdAt: '2026-10-01T00:00:00Z',
  } as SessionMeta;
  await repo.upsertDocMeta(getSessionRoomId(roostMeta.id), roostMeta);
  await repo.upsertDocMeta(getSessionRoomId(loroMeta.id), loroMeta);

  const unsupportedError = Object.assign(new Error('unsupported'), {
    code: -32005,
    data: { code: 'unsupported' },
  });
  const setSessionArchivedMock = vi.fn(async () => {
    throw unsupportedError;
  });
  const commandTransport: CanonicalWorkspaceCommandTransport = {
    createSession: vi.fn(),
    renameSession: vi.fn(),
    setSessionArchived: setSessionArchivedMock,
    setSessionPinned: vi.fn(),
    deleteSession: vi.fn(),
    batchSessions: vi.fn(),
    createSessionTab: vi.fn(),
    createChildSession: vi.fn(),
    changeSettings: vi.fn(),
    saveSchedule: vi.fn(),
    runSchedule: vi.fn(),
    configureAutomation: vi.fn(),
    cancelAutomation: vi.fn(),
    installProvider: vi.fn(),
    probeProvider: vi.fn(),
    authenticateProvider: vi.fn(),
    createCatalogEntity: vi.fn(),
    updateCatalogEntity: vi.fn(),
    deleteCatalogEntity: vi.fn(),
    addProject: vi.fn(),
    removeProject: vi.fn(),
    archiveProject: vi.fn(),
    enableProject: vi.fn(),
    stopProject: vi.fn(),
    renameAgent: vi.fn(),
    deleteAgent: vi.fn(),
    selectSessionModel: vi.fn(),
  };
  const navTransport: CanonicalNavigationTransport = {
    watchGroups: async (_params, onEvent) => {
      queueMicrotask(() => {
        onEvent({
          kind: 'snapshot',
          page: {
            layoutRevision: 1,
            items: [
              { key: 'archive', kind: 'archive', label: 'Archive', count: 2, countKind: 'exact' },
            ],
            after: null,
            hasAfter: false,
            consistency: 'live',
          },
        });
      });
      return { close: () => {} };
    },
    watchRoots: async (_params, onEvent) => {
      queueMicrotask(() => {
        onEvent({
          kind: 'snapshot',
          page: {
            layoutRevision: 1,
            items: [
              {
                id: roostMeta.id,
                kind: 'chat',
                title: roostMeta.title,
                groupKey: 'archive',
                historyBackend: 'roost',
                machineId: TOUR_MACHINE_ID,
                owner: { id: TOUR_USER_ID },
                latestMessageAt: 2_000,
                hasChildren: false,
              },
              {
                id: loroMeta.id,
                kind: 'chat',
                title: loroMeta.title,
                groupKey: 'archive',
                historyBackend: 'loro',
                machineId: TOUR_MACHINE_ID,
                owner: { id: TOUR_USER_ID },
                latestMessageAt: 1_000,
                hasChildren: false,
              },
            ],
            after: null,
            hasAfter: false,
            consistency: 'live',
          },
        });
      });
      return { close: () => {} };
    },
    watchChildren: async () => ({ close: () => {} }),
    readMoreGroups: async () => ({ layoutRevision: 1, items: [], after: null, hasAfter: false }),
    readMoreRoots: async () => ({ layoutRevision: 1, items: [], after: null, hasAfter: false }),
    readMoreChildren: async () => ({ layoutRevision: 1, items: [], after: null, hasAfter: false }),
    locate: async () => null,
    moveSession: async () => {},
    moveSection: async () => {},
  };

  setCanonicalWorkspaceTransportProvider({
    createHistoryTransport: () => null,
    createNavigationTransport: () => navTransport,
    createWorkspaceCommandTransport: () => commandTransport,
  });

  try {
    await renderLanding((store) => {
      store.set(archiveScopeAtom, 'team');
      // Plaintext cloud workspace with empty sessionMetaCacheAtom (canonical navigation disables useVisibleArchivedSessionMetas).
      store.set(workspaceContentModeAtom, {
        accountId: TOUR_USER_ID,
        workspaceSlug: TOUR_WORKSPACE_SLUG,
        workspaceId: TOUR_WORKSPACE_ID,
        descriptor: {
          workspaceId: TOUR_WORKSPACE_ID,
          contentMode: 'plaintext',
          activation: 'active',
          contentModeVersion: 1,
        } as never,
      });
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(TOUR_MACHINE_ID)]: {
          ...buildTourMachine(DEFAULT_TOUR_IDENTITY),
          ownerUserId: TOUR_USER_ID,
        },
      });
      store.set(sessionMetaCacheAtom, {});
      store.set(runtimeAtom, {
        ...store.get(runtimeAtom)!,
        contentMode: 'plaintext' as never,
        repo,
        writer: createDirectWorkspaceWriter({ repo } as never),
        releaseSessionStore: async () => {},
        readSessionOperationTargets: (target, kind) =>
          readSessionOperationTargets(repo, target, kind),
      });
    }, 'archive');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Archived Roost Chat');
    expect(container.textContent).toContain('Archived Legacy Loro Chat');

    // Selecting a row in canonical archive mode must NOT be cleared by the selection cleanup effect.
    const selectRoost = container.querySelector(
      'input[aria-label="Select Archived Roost Chat"], button[aria-label="Select Archived Roost Chat"]'
    ) as HTMLElement | null;
    expect(selectRoost).not.toBeNull();
    await act(async () => {
      selectRoost!.click();
    });
    expect(
      selectRoost!.getAttribute('aria-checked') ?? (selectRoost as HTMLInputElement).checked
    ).toBeTruthy();

    // Restore both Roost (canonical Unsupported -> fallback) and legacy Loro (bypass canonical).
    const restoreButtons = [...container.querySelectorAll('button[aria-label="Restore session"]')];
    expect(restoreButtons).toHaveLength(2);
    await act(async () => {
      (restoreButtons[0] as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      (restoreButtons[1] as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(setSessionArchivedMock).toHaveBeenCalledTimes(1);
    expect(setSessionArchivedMock).toHaveBeenCalledWith({
      sessionId: 'arch-roost',
      archived: false,
    });
    expect((await repo.getDocMeta(getSessionRoomId(roostMeta.id)))?.meta?.isArchived).toBe(false);
    expect((await repo.getDocMeta(getSessionRoomId(loroMeta.id)))?.meta?.isArchived).toBe(false);
  } finally {
    setCanonicalWorkspaceTransportProvider(null);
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

it('desktop sidebar renders an expanded local-project section without initialization errors', async () => {
  await renderLanding((store) => {
    store.set(chatScopeAtom, 'team');
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(TOUR_MACHINE_ID)]: {
        ...buildTourMachine(DEFAULT_TOUR_IDENTITY),
        ownerUserId: TOUR_USER_ID,
      },
    });
  }, 'sidebar');
  expect(container.textContent).toContain(DEFAULT_TOUR_IDENTITY.projectName);
});

it('canonical sidebar Mark all as read and Archive settled cover unpaged sessions from sessionMetaCacheAtom', async () => {
  const flushFrames = () =>
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
  const repo = await LoroRepo.create({});
  const nowMs = getServerNow();
  const loadedUnread: SessionMeta = {
    id: 'canon-unread-loaded' as SessionId,
    machineId: TOUR_MACHINE_ID,
    userId: TOUR_USER_ID,
    title: 'Loaded Unread',
    lastMessageAt: nowMs - 1_000,
    lastReadAt: nowMs - 5_000,
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: '2026-10-01T00:00:00Z',
  };
  const unpagedUnread: SessionMeta = {
    id: 'canon-unread-unpaged' as SessionId,
    machineId: TOUR_MACHINE_ID,
    userId: TOUR_USER_ID,
    title: 'Unpaged Unread',
    lastMessageAt: nowMs - 2_000,
    lastReadAt: nowMs - 9_000,
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: '2026-10-01T00:00:00Z',
  };
  const unpagedUnreadChild: SessionMeta = {
    id: 'canon-unread-child' as SessionId,
    parentSessionId: unpagedUnread.id,
    machineId: TOUR_MACHINE_ID,
    userId: TOUR_USER_ID,
    title: 'Unpaged Unread Child',
    lastMessageAt: nowMs - 500,
    lastReadAt: nowMs - 9_000,
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: '2026-10-01T00:00:00Z',
  };
  const loadedSettled: SessionMeta = {
    id: 'canon-settled-loaded' as SessionId,
    machineId: TOUR_MACHINE_ID,
    userId: TOUR_USER_ID,
    title: 'Loaded Settled',
    settledAt: nowMs - 10_000,
    lastMessageAt: nowMs - 10_000,
    lastReadAt: nowMs - 10_000,
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: '2026-10-01T00:00:00Z',
  };
  const unpagedSettled: SessionMeta = {
    id: 'canon-settled-unpaged' as SessionId,
    machineId: TOUR_MACHINE_ID,
    userId: TOUR_USER_ID,
    title: 'Unpaged Settled',
    settledAt: nowMs - 20_000,
    lastMessageAt: nowMs - 20_000,
    lastReadAt: nowMs - 20_000,
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: '2026-10-01T00:00:00Z',
  };
  for (const meta of [
    loadedUnread,
    unpagedUnread,
    unpagedUnreadChild,
    loadedSettled,
    unpagedSettled,
  ]) {
    await repo.upsertDocMeta(getSessionRoomId(meta.id), meta);
  }

  // Canonical navigation only has the first page loaded (loadedUnread + loadedSettled).
  const navTransport: CanonicalNavigationTransport = {
    watchGroups: async (_params, onEvent) => {
      queueMicrotask(() => {
        onEvent({
          kind: 'snapshot',
          page: {
            layoutRevision: 1,
            items: [
              { key: 'focus', kind: 'focus', label: 'Focus', count: 2, countKind: 'exact' },
              { key: 'settled', kind: 'settled', label: 'Settled', count: 2, countKind: 'exact' },
            ],
            after: null,
            hasAfter: false,
            consistency: 'live',
          },
        });
      });
      return { close: () => {} };
    },
    watchRoots: async (params, onEvent) => {
      queueMicrotask(() => {
        const groupKey = params.part.kind === 'roots' ? params.part.group : '';
        const items =
          groupKey === 'focus'
            ? [
                {
                  id: loadedUnread.id,
                  kind: 'chat' as const,
                  title: loadedUnread.title,
                  groupKey: 'focus',
                  historyBackend: 'loro' as const,
                  machineId: TOUR_MACHINE_ID,
                  owner: { id: TOUR_USER_ID },
                  latestMessageAt: loadedUnread.lastMessageAt,
                  hasUnreadMessages: true,
                  hasChildren: false,
                },
              ]
            : [
                {
                  id: loadedSettled.id,
                  kind: 'chat' as const,
                  title: loadedSettled.title,
                  groupKey: 'settled',
                  historyBackend: 'loro' as const,
                  machineId: TOUR_MACHINE_ID,
                  owner: { id: TOUR_USER_ID },
                  latestMessageAt: loadedSettled.lastMessageAt,
                  settledAt: loadedSettled.settledAt,
                  canManage: true,
                  hasChildren: false,
                },
              ];
        onEvent({
          kind: 'snapshot',
          page: {
            layoutRevision: 1,
            items,
            after: 'more-cursor',
            hasAfter: true,
            consistency: 'live',
          },
        });
      });
      return { close: () => {} };
    },
    watchChildren: async () => ({ close: () => {} }),
    readMoreGroups: async () => ({ layoutRevision: 1, items: [], after: null, hasAfter: false }),
    readMoreRoots: async () => ({ layoutRevision: 1, items: [], after: null, hasAfter: false }),
    readMoreChildren: async () => ({ layoutRevision: 1, items: [], after: null, hasAfter: false }),
    locate: async () => null,
    moveSession: async () => {},
    moveSection: async () => {},
  };

  setCanonicalWorkspaceTransportProvider({
    createHistoryTransport: () => null,
    createNavigationTransport: () => navTransport,
    createWorkspaceCommandTransport: () => null,
  });

  try {
    await renderLanding((store) => {
      store.set(chatScopeAtom, 'my');
      store.set(sidebarOrganizeModeAtom, 'status');
      store.set(workspaceContentModeAtom, {
        accountId: TOUR_USER_ID,
        workspaceSlug: TOUR_WORKSPACE_SLUG,
        workspaceId: TOUR_WORKSPACE_ID,
        descriptor: {
          workspaceId: TOUR_WORKSPACE_ID,
          contentMode: 'plaintext',
          activation: 'active',
          contentModeVersion: 1,
        } as never,
      });
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(TOUR_MACHINE_ID)]: {
          ...buildTourMachine(DEFAULT_TOUR_IDENTITY),
          ownerUserId: TOUR_USER_ID,
        },
      });
      store.set(sessionMetaCacheAtom, {
        [getSessionRoomId(loadedUnread.id)]: loadedUnread,
        [getSessionRoomId(unpagedUnread.id)]: unpagedUnread,
        [getSessionRoomId(unpagedUnreadChild.id)]: unpagedUnreadChild,
        [getSessionRoomId(loadedSettled.id)]: loadedSettled,
        [getSessionRoomId(unpagedSettled.id)]: unpagedSettled,
      });
      store.set(runtimeAtom, {
        ...store.get(runtimeAtom)!,
        contentMode: 'plaintext' as never,
        repo,
        writer: createDirectWorkspaceWriter({ repo } as never),
        releaseSessionStore: async () => {},
        readSessionOperationTargets: (target, kind) =>
          readSessionOperationTargets(repo, target, kind),
      });
    }, 'sidebar');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await flushFrames();
    });
    await vi.waitFor(() => {
      expect(
        container.querySelector(`[data-sidebar-updated-id="${loadedUnread.id}"]`)
      ).not.toBeNull();
    });

    const trigger = container.querySelector<HTMLElement>('button[aria-label="Filter sidebar"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      await flushFrames();
    });
    const markAllReadItem = document.body.querySelector<HTMLElement>(
      '[data-sidebar-filter-mark-all-read]'
    );
    expect(markAllReadItem).not.toBeNull();
    expect(markAllReadItem?.hasAttribute('data-disabled')).toBe(false);
    await act(async () => {
      markAllReadItem?.click();
      await flushFrames();
    });

    await vi.waitFor(async () => {
      expect((await repo.getDocMeta(getSessionRoomId(loadedUnread.id)))?.meta).toMatchObject({
        lastReadAt: loadedUnread.lastMessageAt,
      });
      expect((await repo.getDocMeta(getSessionRoomId(unpagedUnread.id)))?.meta).toMatchObject({
        lastReadAt: unpagedUnread.lastMessageAt,
      });
      expect((await repo.getDocMeta(getSessionRoomId(unpagedUnreadChild.id)))?.meta).toMatchObject({
        lastReadAt: unpagedUnreadChild.lastMessageAt,
      });
    });

    const settledMenuTrigger = [
      ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Section actions"]'),
    ].at(-1);
    expect(settledMenuTrigger).not.toBeUndefined();
    await act(async () => {
      settledMenuTrigger?.click();
      await flushFrames();
    });
    const archiveSubmenuTrigger = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((el) => el.textContent?.trim() === 'Archive');
    expect(archiveSubmenuTrigger).not.toBeUndefined();
    await act(async () => {
      archiveSubmenuTrigger?.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }));
      archiveSubmenuTrigger?.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      archiveSubmenuTrigger?.focus();
      archiveSubmenuTrigger?.click();
      await flushFrames();
    });
    const archiveAllItem = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((el) => el.textContent?.includes('Archive all conversations'));
    expect(archiveAllItem).not.toBeUndefined();
    await act(async () => {
      archiveAllItem?.click();
      await flushFrames();
    });
    await vi.waitFor(async () => {
      expect((await repo.getDocMeta(getSessionRoomId(loadedSettled.id)))?.meta?.isArchived).toBe(
        true
      );
      expect((await repo.getDocMeta(getSessionRoomId(unpagedSettled.id)))?.meta?.isArchived).toBe(
        true
      );
    });
  } finally {
    setCanonicalWorkspaceTransportProvider(null);
    await repo.destroy();
  }
});

it('desktop sidebar Mark all as read enables and clears unread local-project and open child-tab rows in Status view while leaving woken-snooze and out-of-scope rows untouched', async () => {
  const repo = await LoroRepo.create({});
  const nowMs = getServerNow();
  const localUnread: SessionMeta = {
    id: 'local-unread' as SessionId,
    machineId: TOUR_MACHINE_ID,
    userId: TOUR_USER_ID,
    title: 'Local project unread',
    project: { kind: 'local', localProjectId: TOUR_LOCAL_PROJECT_ID },
    lastMessageAt: nowMs - 2_000,
    lastReadAt: nowMs - 8_000,
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: '2026-10-01T00:00:00Z',
  };
  const parentReadWithChildUnread: SessionMeta = {
    id: 'local-parent-read' as SessionId,
    machineId: TOUR_MACHINE_ID,
    userId: TOUR_USER_ID,
    title: 'Parent read with unread tab',
    project: { kind: 'local', localProjectId: TOUR_LOCAL_PROJECT_ID },
    lastMessageAt: nowMs - 3_000,
    lastReadAt: nowMs - 3_000,
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: '2026-10-01T00:00:00Z',
  };
  const openUnreadChildTab: SessionMeta = {
    id: 'local-open-child-tab' as SessionId,
    parentSessionId: parentReadWithChildUnread.id,
    machineId: TOUR_MACHINE_ID,
    userId: TOUR_USER_ID,
    title: 'Unread child tab',
    project: { kind: 'local', localProjectId: TOUR_LOCAL_PROJECT_ID },
    lastMessageAt: nowMs - 3_000,
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: '2026-10-01T00:00:00Z',
  };
  const wokenSnooze: SessionMeta = {
    id: 'local-woken-snooze' as SessionId,
    machineId: TOUR_MACHINE_ID,
    userId: TOUR_USER_ID,
    title: 'Woken snooze row',
    project: { kind: 'local', localProjectId: TOUR_LOCAL_PROJECT_ID },
    lastMessageAt: nowMs - 9_000,
    lastReadAt: nowMs - 9_000,
    snoozedUntil: nowMs - 1_000,
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: '2026-10-01T00:00:00Z',
  };
  const teammateUnread: SessionMeta = {
    id: 'teammate-local-unread' as SessionId,
    machineId: TOUR_MACHINE_ID,
    userId: 'other-member',
    title: 'Teammate unread',
    project: { kind: 'local', localProjectId: TOUR_LOCAL_PROJECT_ID },
    lastMessageAt: nowMs - 1_500,
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: '2026-10-01T00:00:00Z',
  };
  const allMetas = [
    localUnread,
    parentReadWithChildUnread,
    openUnreadChildTab,
    wokenSnooze,
    teammateUnread,
  ];
  for (const meta of allMetas) {
    await repo.upsertDocMeta(getSessionRoomId(meta.id), meta);
  }
  const writer = createDirectWorkspaceWriter({ repo } as never);
  const flushFrames = () =>
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );

  try {
    const { store } = await renderLanding((targetStore) => {
      targetStore.set(chatScopeAtom, 'my');
      targetStore.set(sidebarOrganizeModeAtom, 'status');
      targetStore.set(machineMetaCacheAtom, {
        [getMachineRoomId(TOUR_MACHINE_ID)]: {
          ...buildTourMachine(DEFAULT_TOUR_IDENTITY),
          ownerUserId: TOUR_USER_ID,
        },
      });
      targetStore.set(
        sessionMetaCacheAtom,
        Object.fromEntries(allMetas.map((meta) => [getSessionRoomId(meta.id), meta]))
      );
      targetStore.set(runtimeAtom, {
        ...targetStore.get(runtimeAtom)!,
        repo,
        writer,
        releaseSessionStore: async () => {},
        readSessionOperationTargets: (target, kind) =>
          readSessionOperationTargets(repo, target, kind),
      });
    }, 'sidebar');

    for (const id of [localUnread.id, parentReadWithChildUnread.id]) {
      const row = container.querySelector(`[data-sidebar-updated-id="${id}"]`);
      expect(row).not.toBeNull();
      expect(row?.querySelector('[data-session-row-indicator]')).not.toBeNull();
    }
    const wokenRow = container.querySelector(`[data-sidebar-updated-id="${wokenSnooze.id}"]`);
    expect(wokenRow).not.toBeNull();
    expect(wokenRow?.querySelector('[data-session-row-indicator]')).toBeNull();
    expect(wokenRow?.querySelector('[data-session-woken]')).not.toBeNull();

    const trigger = container.querySelector<HTMLElement>('button[aria-label="Filter sidebar"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      await flushFrames();
    });

    const markAllReadItem = document.body.querySelector<HTMLElement>(
      '[data-sidebar-filter-mark-all-read]'
    );
    expect(markAllReadItem).not.toBeNull();
    expect(markAllReadItem?.hasAttribute('data-disabled')).toBe(false);

    await act(async () => {
      markAllReadItem?.click();
      await flushFrames();
    });

    await vi.waitFor(async () => {
      expect((await repo.getDocMeta(getSessionRoomId(localUnread.id)))?.meta).toMatchObject({
        lastReadAt: localUnread.lastMessageAt,
      });
      expect((await repo.getDocMeta(getSessionRoomId(openUnreadChildTab.id)))?.meta).toMatchObject({
        lastReadAt: openUnreadChildTab.lastMessageAt,
      });
      expect((await repo.getDocMeta(getSessionRoomId(wokenSnooze.id)))?.meta).toMatchObject({
        lastReadAt: wokenSnooze.lastMessageAt,
      });
    });
    expect(
      (await repo.getDocMeta(getSessionRoomId(teammateUnread.id)))?.meta.lastReadAt
    ).toBeUndefined();

    const updatedCache = Object.fromEntries(
      await Promise.all(
        allMetas.map(async (meta) => {
          const roomId = getSessionRoomId(meta.id);
          const entry = await repo.getDocMeta(roomId);
          return [roomId, (entry?.meta as SessionMeta) ?? meta] as const;
        })
      )
    );
    await act(async () => {
      store.set(sessionMetaCacheAtom, updatedCache);
    });

    for (const id of [localUnread.id, parentReadWithChildUnread.id, wokenSnooze.id]) {
      const row = container.querySelector(`[data-sidebar-updated-id="${id}"]`);
      expect(row?.querySelector('[data-session-row-indicator]')).toBeNull();
    }
    expect(
      container
        .querySelector(`[data-sidebar-updated-id="${wokenSnooze.id}"]`)
        ?.querySelector('[data-session-woken]')
    ).not.toBeNull();

    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      await flushFrames();
    });
    const disabledItem = document.body.querySelector<HTMLElement>(
      '[data-sidebar-filter-mark-all-read]'
    );
    expect(disabledItem?.hasAttribute('data-disabled')).toBe(true);
  } finally {
    await repo.destroy();
  }
});

it('applies sidebar section actions to the placed conversations, keeping other groups untouched', async () => {
  const repo = await LoroRepo.create({});
  const now = getServerNow();
  const day = 86_400_000;
  const machine = { ...buildTourMachine(DEFAULT_TOUR_IDENTITY), ownerUserId: TOUR_USER_ID };
  const project: SessionMeta = {
    id: 'project-unread' as SessionId,
    machineId: TOUR_MACHINE_ID,
    userId: TOUR_USER_ID,
    title: 'Local project unread',
    project: { kind: 'local', localProjectId: TOUR_LOCAL_PROJECT_ID },
    lastMessageAt: now - 40 * day,
    cliType: 'builtin',
    agentType: 'codex',
    createdAt: new Date(now - 41 * day).toISOString(),
  };
  const tab = { ...project, id: 'project-tab' as SessionId, parentSessionId: project.id };
  const worktree: SessionMeta = {
    ...project,
    id: 'worktree' as SessionId,
    project: { kind: 'github', repoFullName: 'example/api', branch: 'main' },
  };
  const chat = { ...project, id: 'chat' as SessionId, project: undefined };
  const pinned = { ...project, id: 'pinned' as SessionId, isPinned: true };
  const old = { ...project, id: 'old' as SessionId, settledAt: now - 31 * day };
  const recent = { ...project, id: 'recent' as SessionId, settledAt: now - day };
  // A machine with no registered folder, like a Cloud Machine that only runs
  // repository conversations: those are listed under it, not in the repo group.
  const cloudMachineId = 'cloud-machine' as MachineId;
  const cloudMachine = {
    ...machine,
    id: cloudMachineId,
    name: 'Lody Cloud Machine',
    localProjects: {},
  };
  const cloudWorktree: SessionMeta = {
    ...worktree,
    id: 'cloud-worktree' as SessionId,
    machineId: cloudMachineId,
    project: { kind: 'github', repoFullName: 'example/web', branch: 'main' },
  };
  const metas = [project, tab, worktree, cloudWorktree, chat, pinned, old, recent];
  const read = async (session: SessionMeta) =>
    (await repo.getDocMeta(getSessionRoomId(session.id)))?.meta;
  const openMenu = async (name: string) => {
    const section = Array.from(container.querySelectorAll('[data-sidebar-section-header]')).find(
      (header) => header.textContent?.includes(name)
    );
    const trigger = section?.querySelector<HTMLElement>('button[aria-label="Section actions"]');
    expect(trigger, name).toBeTruthy();
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      trigger!.click();
    });
  };
  const option = (label: string) =>
    Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent === label
    )!;
  try {
    for (const meta of metas) await repo.upsertDocMeta(getSessionRoomId(meta.id), meta);
    await renderLanding((store) => {
      store.set(chatScopeAtom, 'my');
      store.set(sidebarOrganizeModeAtom, 'workspace');
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(TOUR_MACHINE_ID)]: machine,
        [getMachineRoomId(cloudMachineId)]: cloudMachine,
      });
      store.set(
        sessionMetaCacheAtom,
        Object.fromEntries(metas.map((meta) => [getSessionRoomId(meta.id), meta]))
      );
      store.set(runtimeAtom, {
        ...store.get(runtimeAtom)!,
        repo,
        writer: createDirectWorkspaceWriter({ repo } as never),
        protectedCodeCollabRole: { get: () => 'write', subscribe: () => () => {} },
        releaseSessionStore: async () => {},
        readSessionOperationTargets: (target, kind) =>
          readSessionOperationTargets(repo, target, kind),
      });
    }, 'sidebar');

    const readIds = new Set<SessionId>();
    for (const [section, group] of [
      [machine.name!, [project, tab]],
      [cloudMachine.name, [cloudWorktree]],
      ['Repositories', [worktree]],
      ['Chats', [chat]],
    ] as const) {
      await openMenu(section);
      await act(async () => option('Mark all as read').click());
      for (const session of group) readIds.add(session.id);
      for (const session of metas) {
        expect((await read(session))?.lastReadAt, session.id).toBe(
          readIds.has(session.id) ? session.lastMessageAt : undefined
        );
      }
    }

    await openMenu('Settled');
    await act(async () => {
      option('Archive').focus();
      option('Archive').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })
      );
    });
    await act(async () => option('Archive conversations older than 30 days').click());
    for (const session of metas) {
      expect((await read(session))?.isArchived === true, session.id).toBe(session.id === old.id);
    }
  } finally {
    await repo.destroy();
  }
});

it('desktop sidebar does not re-render for presence heartbeats, only for a session status change', async () => {
  const { store } = await renderLanding((store) => {
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(TOUR_MACHINE_ID)]: {
        ...buildTourMachine(DEFAULT_TOUR_IDENTITY),
        ownerUserId: TOUR_USER_ID,
      },
    });
  }, 'sidebar');
  const instanceId = 'sidebar-presence-instance' as LodyPresenceInstanceId;
  const sessionId = 'sidebar-presence-session' as SessionId;
  const snapshot = (
    updatedAt: number,
    status: { type: 'running' } | { type: 'requestPermission' }
  ): LodyPresenceStateMap => ({
    [getLodyMachinePresenceKey(TOUR_MACHINE_ID, instanceId)]: {
      kind: 'machine',
      machineId: TOUR_MACHINE_ID,
      instanceId,
      updatedAt,
    },
    [getLodySessionPresenceKey(sessionId, instanceId)]: {
      kind: 'session',
      sessionId,
      machineId: TOUR_MACHINE_ID,
      instanceId,
      status,
      updatedAt,
    },
    [getLodyDesktopForegroundPresenceKey(TOUR_USER_ID, instanceId)]: {
      kind: 'desktop-foreground',
      userId: TOUR_USER_ID,
      instanceId,
      updatedAt,
    },
  });
  const now = getServerNow();
  await act(async () => store.set(setLodyPresenceStatesAtom, snapshot(now, { type: 'running' })));
  sidebarCommits = 0;

  await act(async () =>
    store.set(setLodyPresenceStatesAtom, snapshot(now + 1_000, { type: 'running' }))
  );
  await act(async () => store.set(setLodyPresenceNowMsAtom, now + 2_000));
  expect(sidebarCommits).toBe(0);

  await act(async () =>
    store.set(setLodyPresenceStatesAtom, snapshot(now + 3_000, { type: 'requestPermission' }))
  );
  expect(store.get(sessionLiveStatusesAtom).get(sessionId)).toEqual({
    type: 'requestPermission',
  });
  expect(sidebarCommits).toBeGreaterThan(0);
});

it.each(['workspace', 'updated', 'status'] as const)(
  'desktop sidebar in %s mode leaves rows alone on focus moves and re-renders only the changed row',
  async (mode) => {
    const nowMs = getServerNow();
    const sessions: Record<string, SessionMeta> = {};
    for (let i = 0; i < 24; i++) {
      const id = `render-row-${i}` as SessionId;
      sessions[getSessionRoomId(id)] = {
        id,
        machineId: TOUR_MACHINE_ID,
        userId: TOUR_USER_ID,
        title: `Synthetic session ${i}`,
        lastMessageAt: nowMs - i * 60_000,
        lastReadAt: nowMs - i * 60_000,
        cliType: 'builtin',
        agentType: 'codex',
        createdAt: '2026-10-01T00:00:00Z',
        ...(i === 2 ? { openedBySessionId: 'render-row-1' } : {}),
      } as SessionMeta;
    }
    const { store } = await renderLanding((store) => {
      store.set(sidebarOrganizeModeAtom, mode);
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(TOUR_MACHINE_ID)]: {
          ...buildTourMachine(DEFAULT_TOUR_IDENTITY),
          ownerUserId: TOUR_USER_ID,
        },
      });
      store.set(sessionMetaCacheAtom, sessions);
    }, 'sidebar');
    await act(async () => {});
    expect(sidebarRowRenders.take().length).toBeGreaterThan(1);
    const pointerDown = (target: Element) =>
      target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    const content = container.querySelector('[data-content-focus-target]')!;
    const row = container.querySelector(
      '[data-focus-scope="workspace-sidebar"] [data-scope-item]'
    )!;
    sidebarCommits = 0;

    // Each press moves the active focus scope between the sidebar and the content.
    await act(async () => pointerDown(content));
    await act(async () => pointerDown(row));
    await act(async () => pointerDown(content));
    expect(sidebarCommits).toBe(0);
    expect(sidebarRowRenders.take()).toEqual([]);

    const rename = async (id: string, title: string) => {
      const key = getSessionRoomId(id as SessionId);
      const current = store.get(sessionMetaCacheAtom);
      await act(async () =>
        store.set(sessionMetaCacheAtom, {
          ...current,
          [key]: { ...current[key]!, title } as SessionMeta,
        })
      );
    };
    await rename('render-row-0', 'Renamed top-level session');
    expect(sidebarRowRenders.take()).toEqual(['render-row-0']);
    expect(container.textContent).toContain('Renamed top-level session');
    await rename('render-row-2', 'Renamed opened session');
    expect(sidebarRowRenders.take()).toEqual(['render-row-2']);
    expect(container.textContent).toContain('Renamed opened session');
  }
);

const PAGE_DRAFT_KEY = buildChatLandingDraftKey(TOUR_USER_ID, TOUR_WORKSPACE_SLUG);
function RemountableComposer() {
  const [key, setKey] = useState(0);
  return (
    <>
      <button data-remount onClick={() => setKey((k) => k + 1)}>
        Reopen composer
      </button>
      <ChatLanding key={key} workspaceSlug={TOUR_WORKSPACE_SLUG} />
    </>
  );
}
it.each(['', 'Existing question'])(
  'opens setup target without replacing workspace defaults or draft %j',
  async (prompt) => {
    const agentId = 'configured-sorbet' as AgentConfigId;
    const machineId = 'configured-machine' as typeof TOUR_MACHINE_ID;
    const { store } = await renderLanding(
      (store) => {
        store.set(localProbeResultAtom, {
          ok: true,
          machineId,
          workspaceId: TOUR_WORKSPACE_ID,
        });
        const original = buildTourAgentConfig(DEFAULT_TOUR_IDENTITY);
        store.set(agentConfigMetaCacheAtom, {
          ...store.get(agentConfigMetaCacheAtom),
          [getAgentConfigRoomId(agentId)]: {
            ...original,
            machineId,
            id: agentId,
            name: 'Configured Lody Agent',
            agentType: 'sorbet',
          },
        });
        store.set(machineMetaCacheAtom, {
          [getMachineRoomId(machineId)]: {
            ...buildTourMachine(DEFAULT_TOUR_IDENTITY),
            id: machineId,
            ownerUserId: TOUR_USER_ID,
          },
          [getMachineRoomId(TOUR_MACHINE_ID)]: {
            ...buildTourMachine(DEFAULT_TOUR_IDENTITY),
            ownerUserId: TOUR_USER_ID,
          },
        });
        writeChatLandingDefaults(TOUR_WORKSPACE_ID, {
          contextType: 'chat',
          machineId: TOUR_MACHINE_ID,
          agentId: TOUR_AGENT_CONFIG_ID,
        });
        store.set(chatLandingSessionStateAtomFamily(PAGE_DRAFT_KEY), {
          prompt,
          pastedTextDrafts: [],
          mentionRanges: [],
        });
      },
      'chat',
      <RemountableComposer />
    );
    await act(async () =>
      store.set(firstChatIntentAtom, {
        workspaceId: TOUR_WORKSPACE_ID,
        machineId,
        agentId,
      })
    );
    expect(store.get(firstChatIntentAtom)).toBeNull();
    expect(readChatLandingDefaults(TOUR_WORKSPACE_ID)?.agentId).toBe(TOUR_AGENT_CONFIG_ID);
    expect(container.querySelector('textarea')?.placeholder).toBe(
      prompt ? DEFAULT_TOUR_IDENTITY.agentName : 'Configured Lody Agent'
    );
    await act(async () => container.querySelector<HTMLButtonElement>('[data-remount]')!.click());
    expect(container.querySelector('textarea')?.placeholder).toBe(
      prompt ? DEFAULT_TOUR_IDENTITY.agentName : 'Configured Lody Agent'
    );
    expect(readChatLandingDefaults(TOUR_WORKSPACE_ID)).toMatchObject({
      agentId: TOUR_AGENT_CONFIG_ID,
      machineId: TOUR_MACHINE_ID,
    });
    expect(container.querySelector('textarea')?.value).toBe(prompt);
  }
);

it('a setup-target draft in the local context selects a project on the configured machine', async () => {
  const agentId = 'configured-sorbet' as AgentConfigId;
  const machineId = 'configured-machine' as typeof TOUR_MACHINE_ID;
  const { store } = await renderLanding((store) => {
    store.set(localProbeResultAtom, {
      ok: true,
      machineId,
      workspaceId: TOUR_WORKSPACE_ID,
    });
    const original = buildTourAgentConfig(DEFAULT_TOUR_IDENTITY);
    store.set(agentConfigMetaCacheAtom, {
      ...store.get(agentConfigMetaCacheAtom),
      [getAgentConfigRoomId(agentId)]: {
        ...original,
        machineId,
        id: agentId,
        name: 'Configured Lody Agent',
        agentType: 'sorbet',
      },
    });
    const withoutProjects = (id: MachineId) => ({
      ...buildTourMachine(DEFAULT_TOUR_IDENTITY),
      id,
      ownerUserId: TOUR_USER_ID,
      localProjects: {},
    });
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: withoutProjects(machineId),
      [getMachineRoomId(TOUR_MACHINE_ID)]: withoutProjects(TOUR_MACHINE_ID),
    });
    writeChatLandingDefaults(TOUR_WORKSPACE_ID, {
      contextType: 'local',
      machineId: TOUR_MACHINE_ID,
      agentId: TOUR_AGENT_CONFIG_ID,
    });
    store.set(chatLandingSessionStateAtomFamily(PAGE_DRAFT_KEY), {
      prompt: '',
      pastedTextDrafts: [],
      mentionRanges: [],
    });
  }, 'chat');
  await act(async () =>
    store.set(firstChatIntentAtom, {
      workspaceId: TOUR_WORKSPACE_ID,
      machineId,
      agentId,
    })
  );
  for (let i = 0; i < 5; i++) await act(async () => {});
  expect(store.get(firstChatIntentAtom)).toBeNull();
  const machine = buildTourMachine(DEFAULT_TOUR_IDENTITY);
  await act(async () =>
    store.set(machineMetaCacheAtom, {
      ...store.get(machineMetaCacheAtom),
      [getMachineRoomId(machineId)]: {
        ...machine,
        id: machineId,
        ownerUserId: TOUR_USER_ID,
      },
    })
  );
  for (let i = 0; i < 5; i++) await act(async () => {});
  const row = container.querySelector('[data-unified-project-row]');
  expect(row?.textContent ?? '').toContain(DEFAULT_TOUR_IDENTITY.projectName);
});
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
  host?: (accepted: SessionId[]) => ReactNode,
  e2eeRuntime?: Partial<E2eeWorkspaceRuntime>
) {
  const repo = await LoroRepo.create({});
  const accepted: SessionId[] = [];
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
        }}
      />
    ),
    e2eeRuntime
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
  return { ...rendered, repo, accepted, send, expectPageDraftUntouched };
}

it.each(['click', 'Enter'])(
  'keeps the private draft editable until reservation and sends only on a new %s',
  async (action) => {
    const realView = await vi.importActual<typeof landingView>(
      '../src/components/chat/chat-landing-view'
    );
    const view = vi
      .spyOn(landingView, 'ChatLandingView')
      .mockImplementation(realView.ChatLandingView);
    onTestFinished(() => view.mockRestore());
    const reservation = Promise.withResolvers<string>();
    const privateId = 'ps1_reserved' as SessionId;
    const protocolCapabilities = {
      e2eePrivateSessions: 1,
      e2eeRoostStreams: 1,
      sessionInputDispatch: 1,
      sessionHistory: SESSION_HISTORY_PROTOCOL_VERSION,
    };
    const turns: { sessionId: string; prompt?: string }[] = [];
    const recordTurn: WorkspaceWriter['appendSessionTurn'] = async (sessionId, entry) => {
      turns.push({ sessionId, prompt: entry.inputConfig?.prompt });
    };
    const landing = await renderEmbeddedLanding(
      recordTurn,
      (store) => {
        store.set(runtimeInitializingAtom, false);
        store.set(runtimeAtom, {
          ...store.get(runtimeAtom)!,
          pendingSends: createPendingSessionSends({
            prepare: async (send) => send,
            write: ({ sessionId, entry }) => recordTurn(sessionId, entry),
            deliver: async () => {},
          }),
          requestLocalProjectBranches: async (machineId, localProjectId) => ({
            type: 'local-project/list-branches_response',
            machineId,
            localProjectId,
            workspaceId: TOUR_WORKSPACE_ID,
            success: true,
            result: { git: false },
            observedAtMs: 1,
          }),
        });
        store.set(machineMetaCacheAtom, {
          [getMachineRoomId(TOUR_MACHINE_ID)]: {
            ...buildTourMachine(DEFAULT_TOUR_IDENTITY),
            ownerUserId: TOUR_USER_ID,
            protocolCapabilities,
          },
        });
        store.set(chatLandingSessionStateAtomFamily(PAGE_DRAFT_KEY), {
          prompt: '',
          pastedTextDrafts: [],
          mentionRanges: [],
        });
        writeChatLandingDefaults(TOUR_WORKSPACE_ID, {
          contextType: 'local',
          machineId: TOUR_MACHINE_ID,
          agentId: TOUR_AGENT_CONFIG_ID,
          localProjectId: TOUR_LOCAL_PROJECT_ID,
        });
      },
      () => <ChatLanding workspaceSlug={TOUR_WORKSPACE_SLUG} />,
      { preparePrivateConversation: () => reservation.promise }
    );
    onTestFinished(() => landing.repo.destroy());
    await landing.repo.upsertDocMeta(getMachineRoomId(TOUR_MACHINE_ID), { protocolCapabilities });
    const toggle = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Start a private chat'
    )!;
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.disabled).toBe(true);
    const input = composerIn(container);
    expect(input.disabled).toBe(false);
    input.edit('Hello privately');
    const send = container.querySelector<HTMLButtonElement>('[data-testid="composer-send"]')!;
    expect(send.disabled).toBe(true);
    const pressEnter = () => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      input.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    };
    await act(async () => {
      send.click();
      pressEnter();
    });
    expect(input.value).toBe('Hello privately');
    expect(turns).toEqual([]);
    await act(async () => reservation.resolve(privateId));
    expect(landing.store.get(chatLandingDraftSessionIdAtomFamily(PAGE_DRAFT_KEY))).toBe(privateId);
    expect(turns).toEqual([]);
    expect(input.value).toBe('Hello privately');
    expect(send.disabled).toBe(false);
    await act(async () => (action === 'click' ? send.click() : pressEnter()));
    expect(turns).toEqual([{ sessionId: privateId, prompt: 'Hello privately' }]);
    expect((await landing.repo.getDocMeta(getSessionRoomId(privateId)))?.meta).toMatchObject({
      historyBackend: 'roost',
      machineId: TOUR_MACHINE_ID,
      project: { kind: 'local', localProjectId: TOUR_LOCAL_PROJECT_ID },
    });
    expect(landing.store.get(chatLandingSessionStateAtomFamily(PAGE_DRAFT_KEY)).prompt).toBe('');
  }
);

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

it('the Convert-to-task dialog seeds its draft, closes on Start task and hands over the accepted session', async () => {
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
    // The write has not answered, and the dialog has already asked to close.
    expect(landing.accepted).toEqual([]);
    expect(openChanges).toEqual([false]);

    await act(async () => releaseWrite());
    expect(landing.accepted).toEqual(written);
    expect(openChanges).toEqual([false]);
    expect(landing.router.state.location.pathname).toBe('/chat');
    landing.expectPageDraftUntouched();
  } finally {
    await landing.repo.destroy();
  }
});

it('a task whose dialog is gone retries with the same input and leaves the next draft alone', async () => {
  const attempts: SessionId[] = [];
  let fail = true;
  const reported = vi.spyOn(toastManager, 'add');
  function Host({ accepted }: { accepted: SessionId[] }) {
    const [open, setOpen] = useState(true);
    return open ? (
      <TodayConvertDialog
        open
        prompt="Plan the launch"
        onAccepted={(sessionId) => accepted.push(sessionId)}
        onOpenChange={setOpen}
      />
    ) : null;
  }
  const landing = await renderEmbeddedLanding(
    async (sessionId) => {
      attempts.push(sessionId as SessionId);
      if (fail) throw new Error('Workspace storage unavailable');
    },
    undefined,
    (accepted) => <Host accepted={accepted} />
  );
  try {
    await landing.send();
    expect(document.querySelector('[data-testid="today-convert-dialog"]')).toBeNull();
    expect(landing.accepted).toEqual([]);
    const failure = reported.mock.lastCall![0];
    expect(failure.description).toBe('Workspace storage unavailable');

    const draft = chatLandingSessionStateAtomFamily(SURFACE_DRAFT_KEY);
    await act(async () =>
      landing.store.set(draft, (previous) => ({ ...previous, prompt: 'the next node' }))
    );
    fail = false;
    await act(async () => failure.actionProps!.onClick!({} as React.MouseEvent<HTMLButtonElement>));
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]);
    expect(landing.accepted).toEqual([attempts[0]]);
    expect((await landing.repo.getDocMeta(getSessionRoomId(attempts[0]!)))?.meta).toMatchObject({
      title: 'Plan the launch',
    });
    expect(landing.store.get(draft).prompt).toBe('the next node');
  } finally {
    reported.mockRestore();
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
        command: 'lody machine pair --offer synthetic-e2ee-token',
        payload: 'synthetic-e2ee-token',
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
      landingWithPairingHost(),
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
    expect(
      dialog()!.querySelector('[aria-label="One-time connection command"]')?.textContent
    ).toContain("--e2ee-offer 'synthetic-e2ee-token'");

    const closeButton = dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    expect(closeButton).not.toBeNull();
    await act(async () => closeButton!.click());
    expect(dialog()).toBeNull();

    await openAddMachine();
    expect(dialog()).not.toBeNull();
    expect(
      dialog()!.querySelector('[aria-label="One-time connection command"]')?.textContent
    ).toContain("--e2ee-offer 'synthetic-e2ee-token'");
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

  await renderLanding(undefined, 'chat', landingWithPairingHost(), e2eeRuntime);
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

function seedGitLabLandingStore(
  store: ReturnType<typeof createTourStore>,
  prompt: string,
  defaultBranch: string
) {
  store.set(runtimeAtom, {
    ...store.get(runtimeAtom)!,
    requestMachineGitHostControl: async () => ({
      ok: true,
      type: 'machine/git-host-control',
      branches: { branches: [defaultBranch], defaultBranch },
    }),
  } as never);
  store.set(runtimeInitializingAtom, false);
  store.set(docMetaCacheReadyAtom, true);
  store.set(localProbeAttemptedAtom, true);
  store.set(localProbeResultAtom, {
    ok: true,
    machineId: TOUR_MACHINE_ID,
    workspaceId: TOUR_WORKSPACE_ID,
  });
  store.set(chatLandingSessionStateAtomFamily(PAGE_DRAFT_KEY), {
    prompt,
    pastedTextDrafts: [],
    mentionRanges: [],
  });
  store.set(chatLandingDraftSessionIdAtomFamily(PAGE_DRAFT_KEY), RESERVED_ID);
}

it('restores a remembered desktop GitLab project on plain /chat instead of creating a plain chat', async () => {
  localStorage.clear();
  const gitlabRepo = {
    provider: 'gitlab' as const,
    baseUrl: 'https://git.corp.internal',
    repoPath: 'platform/api',
  };
  localStorage.setItem(
    'lody-gitlab-projects',
    JSON.stringify({
      [JSON.stringify([TOUR_USER_ID, TOUR_WORKSPACE_ID, TOUR_MACHINE_ID])]: [
        {
          instanceId: 'gl-inst-1',
          remoteRepo: gitlabRepo,
          defaultBranch: 'main',
        },
      ],
    })
  );

  const turns: SessionId[] = [];
  const landing = await renderEmbeddedLanding(
    async (sessionId) => {
      turns.push(sessionId as SessionId);
    },
    (store) => {
      seedGitLabLandingStore(store, 'Investigate GitLab CI failure', 'main');
      writeChatLandingDefaults(TOUR_WORKSPACE_ID, {
        contextType: 'chat',
        agentId: TOUR_AGENT_CONFIG_ID,
        machineId: TOUR_MACHINE_ID,
        lastUsedProject: {
          kind: 'gitlab',
          machineId: TOUR_MACHINE_ID,
          remoteRepo: gitlabRepo,
          defaultBranch: 'main',
        },
      });
    },
    () => <ChatLanding workspaceSlug={TOUR_WORKSPACE_SLUG} />
  );
  try {
    await landing.send();
    expect(turns).toEqual([RESERVED_ID]);
    expect((await landing.repo.getDocMeta(getSessionRoomId(RESERVED_ID)))?.meta).toMatchObject({
      id: RESERVED_ID,
      isWorktree: true,
      baseBranch: 'main',
      project: {
        kind: 'gitlab',
        remoteRepo: gitlabRepo,
        branch: 'main',
      },
    });
  } finally {
    await landing.repo.destroy();
    localStorage.clear();
  }
});

it('preserves a sidebar-preselected GitLab repo even without device-local project cache or GitHub repos', async () => {
  localStorage.clear();
  const gitlabRepo = {
    provider: 'gitlab' as const,
    baseUrl: 'https://git.corp.internal/gitlab',
    repoPath: 'team/sub/service',
  };
  const turns: SessionId[] = [];
  const syncedSearches: unknown[] = [];
  const landing = await renderEmbeddedLanding(
    async (sessionId) => {
      turns.push(sessionId as SessionId);
    },
    (store) => {
      seedGitLabLandingStore(store, 'Fix GitLab worktree bug', 'release');
    },
    () => (
      <ChatLanding
        workspaceSlug={TOUR_WORKSPACE_SLUG}
        preSelection={{
          context: 'gitlab',
          machine: TOUR_MACHINE_ID,
          repo: gitlabRepo.repoPath,
          baseUrl: gitlabRepo.baseUrl,
        }}
        onSelectionUrlSync={(next) => syncedSearches.push(next)}
      />
    )
  );
  try {
    await landing.send();
    expect(turns).toEqual([RESERVED_ID]);
    expect(syncedSearches).toEqual([]);
    expect((await landing.repo.getDocMeta(getSessionRoomId(RESERVED_ID)))?.meta).toMatchObject({
      id: RESERVED_ID,
      isWorktree: true,
      baseBranch: 'release',
      project: {
        kind: 'gitlab',
        remoteRepo: gitlabRepo,
        branch: 'release',
      },
    });
  } finally {
    await landing.repo.destroy();
    localStorage.clear();
  }
});
