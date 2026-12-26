import type { Meta, StoryObj } from '@storybook/react';
import { useEffect, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { LoroRepo } from 'loro-repo';
import {
  getMachineRoomId,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  readSessionOperationTargets,
  type MachineId,
  type MachineMeta,
  type SessionHistory,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import {
  CLOUD_PLATFORM_CAPABILITIES,
  createStaticStore,
  type CloudApi,
  type PlatformProvider,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { userAtom } from '@/atoms';
import { archiveScopeAtom } from '@/atoms/sidebar-state';
import {
  docMetaCacheReadyAtom,
  docMetaCacheScopeAtom,
  machineMetaCacheAtom,
  sessionMetaCacheAtom,
} from '@/atoms/doc-meta';
import {
  AuthenticatedConvexContext,
  type AuthenticatedConvexContextValue,
} from '@/hooks/use-authenticated-convex';
import {
  runtimeAtom,
  type SessionDocState,
  type SessionDocStore,
  type WorkspaceRuntime,
} from '@/atoms/runtime';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { Toast } from '@lody/ui';
import { toastManager } from '@/lib/toast';
import { createConversationViewFromHistory } from '@/lib/conversation-view';
import { createDirectWorkspaceWriter } from '@/providers/workspace-writer-impl';
import { ArchiveView } from '@/components/archive/archive-view';
import SessionDetailWithHistoryAccess from '@/components/sessions/session-detail';

const WORKSPACE_ID = 'ws-proof-1' as WorkspaceId;
const WORKSPACE_SLUG = 'storybook';
const MACHINE_ID = 'machine-shared-1' as MachineId;
const MAIN_SESSION_ID = 'main-session-1' as SessionId;
const SIDE_CHAT_ID = 'side-chat-1' as SessionId;
const SIDE_CHAT_CLOSED_ID = 'side-chat-closed-2' as SessionId;
const ARCHIVED_OWN_ID = 'arch-own-1' as SessionId;
const ARCHIVED_COLLEAGUE_ID = 'arch-colleague-1' as SessionId;
const MEMBER_USER_ID = 'user-member-1';
const COLLEAGUE_USER_ID = 'user-colleague-2';
const ADMIN_USER_ID = 'user-admin-3';

const shellStyles = stylex.create({
  root: {
    height: '100vh',
    width: '100vw',
    overflow: 'hidden',
    backgroundColor: 'hsl(var(--background) / 1)',
    color: 'hsl(var(--foreground) / 1)',
  },
});

declare global {
  interface Window {
    __sideChatCloseProof?: {
      terminated: SessionId[];
      readLoroState: (sessionId: string) => Promise<{
        existenceMark: unknown;
        deleted: boolean;
        meta: Record<string, unknown> | null;
      }>;
    };
  }
}

const STORY_AUTH_VALUE: AuthenticatedConvexContextValue = {
  authSessionId: 'story-auth-session',
  isAuthenticated: true,
  isLoading: false,
  isRecovering: false,
  confirmedUnauthenticated: false,
  claimAutomaticCommand: () => true,
  requestAuthRecovery: () => {},
};

function createFakeCloudApi(
  visibleMachines: ReadonlyArray<{
    machineId: MachineId;
    ownerUserId: string;
    sharedWithTeam: boolean;
    updatedAt: number;
  }>
): CloudApi {
  return {
    useQuery: ((operation: { name: string }, args: unknown) => {
      if (args === 'skip') return undefined;
      if (operation.name === 'machines:listVisibleMachines') return visibleMachines;
      if (operation.name === 'machines:listVisibleLocalProjects') return [];
      if (operation.name.startsWith('billing:')) {
        return { effectivePlanTier: 'plus', checkoutPending: false };
      }
      return undefined;
    }) as CloudApi['useQuery'],
    useMutation: (() => async () => ({})) as CloudApi['useMutation'],
    useAction: (() => async () => undefined) as CloudApi['useAction'],
  };
}

function createStaticSessionStore(
  sessionId: SessionId,
  history: SessionHistory[]
): SessionDocStore {
  let state = {
    session: { id: sessionId },
    mq: [],
  } as unknown as SessionDocState;
  const listeners = new Set<(next: SessionDocState) => void>();
  const syncState = { status: 'synced' as const, hasRemotePeers: false };
  const view = createConversationViewFromHistory({
    sessionId,
    getHistory: () => history,
    subscribe: () => () => {},
  });
  return {
    sessionId,
    roomId: getSessionRoomId(sessionId),
    historyBackend: 'loro',
    firstSynced: Promise.resolve(),
    acquireSync: () => () => {},
    getSyncState: () => syncState,
    subscribeSyncState: () => () => {},
    getState: () => state,
    setState: (updater: SessionDocStore['setState'] extends (u: infer U) => void ? U : never) => {
      if (typeof updater === 'function') {
        const draft = structuredClone(state);
        const result = updater(draft as never);
        state = (result ?? draft) as SessionDocState;
      } else {
        state = { ...state, ...updater } as SessionDocState;
      }
      for (const listener of listeners) listener(state);
    },
    subscribe: (listener: (next: SessionDocState) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    history: view,
    sessionData: {
      history: {
        readTurn: async () => ({ state: 'missing' as const }),
        count: async () => history.length,
        readDirectory: async () => [],
      },
      commands: {
        applyHistoryAction: async () => ({
          status: 'accepted' as const,
          matched: true,
          receipt: { kind: 'history-action' as const },
        }),
      },
    },
  } as unknown as SessionDocStore;
}

function createStoryPlatform(options: {
  accountId: string;
  workspaceRole: string;
  visibleMachines: ReadonlyArray<{
    machineId: MachineId;
    ownerUserId: string;
    sharedWithTeam: boolean;
    updatedAt: number;
  }>;
  readSharedSessionIds?: readonly string[];
}): PlatformProvider {
  const sessionAccess: PlatformProvider['sessionAccess'] = options.readSharedSessionIds?.length
    ? {
        list: async () => [
          {
            machineId: MACHINE_ID,
            readSharedSessionIds: options.readSharedSessionIds!,
            canManage: false,
          },
        ],
        read: async () => ({
          machineId: MACHINE_ID,
          readSharedSessionIds: options.readSharedSessionIds!,
          canManage: false,
        }),
        set: async () => ({ status: 'saved' as const }),
        subscribe: () => () => {},
      }
    : undefined;
  return {
    kind: 'cloud',
    sessionAccess,
    identity: {
      session: createStaticStore({
        status: 'authenticated',
        user: {
          id: options.accountId,
          email: `${options.accountId}@example.test`,
          name: options.accountId === MEMBER_USER_ID ? 'Alex Member' : 'Sam Owner',
        },
      }),
      signOut: async () => {},
    },
    workspaces: {
      state: createStaticStore({
        status: 'ready',
        activeWorkspaceId: WORKSPACE_ID,
        workspaces: [
          {
            id: WORKSPACE_ID,
            name: 'Proof Workspace',
            slug: WORKSPACE_SLUG,
            role: options.workspaceRole,
          },
        ],
      }),
      setActive: async () => {},
    },
    capabilities: CLOUD_PLATFORM_CAPABILITIES,
    cloudApi: createFakeCloudApi(options.visibleMachines),
    sync: { mode: 'cloud' },
  };
}

function buildSyntheticHistory(
  userText: string,
  assistantText: string,
  prefix: string
): SessionHistory[] {
  return [
    {
      id: `${prefix}-user-1`,
      role: 'user',
      timestamp: '2026-12-25T02:00:00.000Z',
      items: [{ type: 'text', text: userText }],
    },
    {
      id: `${prefix}-assistant-1`,
      role: 'assistant',
      timestamp: '2026-12-25T02:00:10.000Z',
      items: [{ type: 'text', text: assistantText }],
    },
  ] as unknown as SessionHistory[];
}

const DEFAULT_TERMINATE_RESULT = { success: true } as const;

function RealLoroHarness({
  accountId,
  workspaceRole,
  sessions,
  histories,
  initialOpenSideChatId,
  hasMachineAccess = true,
  readSharedSessionIds,
  terminateResult = DEFAULT_TERMINATE_RESULT,
  hangTerminate = false,
  children,
}: {
  accountId: string;
  workspaceRole: string;
  sessions: readonly SessionMeta[];
  histories?: Record<string, SessionHistory[]>;
  initialOpenSideChatId?: SessionId;
  hasMachineAccess?: boolean;
  readSharedSessionIds?: readonly string[];
  terminateResult?: { success: boolean; error?: string };
  hangTerminate?: boolean;
  children: React.ReactNode;
}) {
  const [readyState, setReadyState] = useState<{
    store: ReturnType<typeof createStore>;
    platform: PlatformProvider;
    repo: LoroRepo;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    let createdRepo: LoroRepo | null = null;
    void (async () => {
      if (initialOpenSideChatId && typeof window !== 'undefined') {
        window.localStorage.setItem(
          `lody:last-active-tab:${MAIN_SESSION_ID}`,
          JSON.stringify({
            sidePanel: {
              open: true,
              openPanels: [],
              activeTab: `session:${initialOpenSideChatId}`,
              tabOrder: [`session:${initialOpenSideChatId}`],
            },
          })
        );
      }

      const repo = await LoroRepo.create({});
      createdRepo = repo;
      const store = createStore();
      const machineMeta = {
        id: MACHINE_ID,
        name: 'Shared Dev Mac',
        ownerUserId: COLLEAGUE_USER_ID,
        sharedWithTeam: true,
      } as unknown as MachineMeta;

      await repo.upsertDocMeta(getMachineRoomId(MACHINE_ID), machineMeta as never);
      for (const session of sessions) {
        await repo.upsertDocMeta(getSessionRoomId(session.id), session as never);
      }

      const syncCacheFromRepo = async () => {
        const docs = await repo.listDoc({});
        const nextSessions: Record<string, SessionMeta> = {};
        for (const row of docs) {
          if (row.docId.startsWith('session-') && !isLoroRepoDocDeleted(row)) {
            nextSessions[row.docId] = row.meta as unknown as SessionMeta;
          }
        }
        store.set(sessionMetaCacheAtom, nextSessions);
      };

      const baseWriter = createDirectWorkspaceWriter({ repo } as never);
      const writer = {
        ...baseWriter,
        upsertDocMeta: async (roomId: string, patch: Record<string, unknown>) => {
          await baseWriter.upsertDocMeta(roomId, patch);
          await syncCacheFromRepo();
        },
        deleteDoc: async (roomId: string) => {
          await baseWriter.deleteDoc(roomId);
          await syncCacheFromRepo();
        },
      };

      const stores = new Map<string, SessionDocStore>();
      for (const [id, turns] of Object.entries(histories ?? {})) {
        stores.set(id, createStaticSessionStore(id as SessionId, turns));
      }

      const terminated: SessionId[] = [];
      const runtime = {
        workspaceId: WORKSPACE_ID,
        workspaceSlug: WORKSPACE_SLUG,
        accountId,
        contentMode: 'plaintext' as const,
        repo,
        writer,
        acquireSessionStore: async (sessionId: SessionId) => {
          const existing = stores.get(sessionId);
          if (existing) return existing;
          const created = createStaticSessionStore(sessionId, []);
          stores.set(sessionId, created);
          return created;
        },
        releaseSessionStoreRef: () => {},
        releaseSessionStore: async () => {},
        readSessionOperationTargets: (
          sessionId: SessionId,
          operation: 'archive' | 'restore' | 'delete' | 'collaboration'
        ) => readSessionOperationTargets(repo, sessionId, operation),
        requestSessionTerminate: async (_machineId: MachineId, sessionId: SessionId) => {
          terminated.push(sessionId);
          if (hangTerminate) {
            return await new Promise<{ success: boolean; error?: string }>(() => {});
          }
          return terminateResult;
        },
        requestSessionCancel: async () => ({ success: true }),
        requestSessionDispatch: async () => ({ success: true }),
        getLocalMachinePresence: () => null,
        subscribePromptSuggestion: () => () => {},
        getPromptSuggestion: () => undefined,
        publishSessionViewing: () => () => {},
        subscribeSessionViewing: () => () => {},
        getSessionViewing: () => [],
      } as unknown as WorkspaceRuntime;

      store.set(currentWorkspaceSlugAtom, WORKSPACE_SLUG);
      store.set(currentWorkspaceIdAtom, WORKSPACE_ID);
      store.set(archiveScopeAtom, 'team');
      store.set(userAtom, {
        id: accountId,
        email: `${accountId}@example.test`,
        name: accountId === MEMBER_USER_ID ? 'Alex Member' : 'Sam Owner',
      } as never);
      store.set(workspaceContentModeAtom, {
        accountId,
        workspaceId: WORKSPACE_ID,
        workspaceSlug: WORKSPACE_SLUG,
        descriptor: {
          workspaceId: WORKSPACE_ID,
          contentMode: 'plaintext',
          contentModeVersion: 1,
        },
      });
      store.set(machineMetaCacheAtom, { [getMachineRoomId(MACHINE_ID)]: machineMeta });
      await syncCacheFromRepo();
      store.set(docMetaCacheScopeAtom, {
        runtime,
        workspaceId: WORKSPACE_ID,
        workspaceSlug: WORKSPACE_SLUG,
        ready: true,
      });
      store.set(docMetaCacheReadyAtom, true);
      store.set(runtimeAtom, runtime);

      const platform = createStoryPlatform({
        accountId,
        workspaceRole,
        visibleMachines: hasMachineAccess
          ? [
              {
                machineId: MACHINE_ID,
                ownerUserId: COLLEAGUE_USER_ID,
                sharedWithTeam: true,
                updatedAt: 1,
              },
            ]
          : [],
        readSharedSessionIds,
      });

      window.__sideChatCloseProof = {
        terminated,
        readLoroState: async (sessionId: string) => {
          const roomId = getSessionRoomId(sessionId as SessionId);
          const metaFlock = repo.getMeta();
          const existenceMark = metaFlock ? metaFlock.get(['e', roomId]) : undefined;
          const docMeta = await repo.getDocMeta(roomId);
          return {
            existenceMark,
            deleted: isLoroRepoDocDeleted(docMeta),
            meta: docMeta?.meta ? ({ ...docMeta.meta } as Record<string, unknown>) : null,
          };
        },
      };

      if (!cancelled) {
        setReadyState({ store, platform, repo });
      }
    })();

    return () => {
      cancelled = true;
      void createdRepo?.destroy();
    };
  }, [
    accountId,
    workspaceRole,
    sessions,
    histories,
    initialOpenSideChatId,
    hasMachineAccess,
    readSharedSessionIds,
    terminateResult,
    hangTerminate,
  ]);

  if (!readyState) return null;
  return (
    <AuthenticatedConvexContext.Provider value={STORY_AUTH_VALUE}>
      <PlatformContext.Provider value={readyState.platform}>
        <JotaiProvider store={readyState.store}>
          <div {...stylex.props(shellStyles.root)}>
            {children}
            <Toast.Provider manager={toastManager} />
          </div>
        </JotaiProvider>
      </PlatformContext.Provider>
    </AuthenticatedConvexContext.Provider>
  );
}

const SIDE_CHAT_SESSIONS: readonly SessionMeta[] = [
  {
    id: MAIN_SESSION_ID,
    title: 'Investigate checkout retry backoff',
    machineId: MACHINE_ID,
    userId: MEMBER_USER_ID,
    isArchived: false,
    createdAt: '2026-12-25T01:00:00.000Z',
    lastMessageAt: 1_766_624_400_000,
    lastReadAt: 1_766_624_500_000,
  } as SessionMeta,
  {
    id: SIDE_CHAT_ID,
    title: 'Follow-up on retry backoff',
    machineId: MACHINE_ID,
    userId: MEMBER_USER_ID,
    parentSessionId: MAIN_SESSION_ID,
    childSessionPlacement: 'side-panel',
    isArchived: false,
    createdAt: '2026-12-25T01:05:00.000Z',
    lastMessageAt: 1_766_624_700_000,
    lastReadAt: 1_766_624_700_000,
  } as SessionMeta,
];

const SIDE_CHAT_HISTORIES: Record<string, SessionHistory[]> = {
  [MAIN_SESSION_ID]: buildSyntheticHistory(
    'Why did the checkout retry loop stall?',
    'The exponential backoff cap was missing when jitter exceeded 30s.',
    'main'
  ),
  [SIDE_CHAT_ID]: buildSyntheticHistory(
    'Does the jitter cap also apply to webhook retries?',
    'Yes — webhook retries share the same backoff helper, so clamping it to 30s fixes both.',
    'side'
  ),
};

const ARCHIVED_SESSIONS: readonly SessionMeta[] = [
  {
    id: ARCHIVED_OWN_ID,
    title: 'Fix flaky checkout retry',
    machineId: MACHINE_ID,
    userId: MEMBER_USER_ID,
    isArchived: true,
    createdAt: '2026-12-24T10:00:00.000Z',
    lastMessageAt: 1_766_570_400_000,
  } as SessionMeta,
  {
    id: ARCHIVED_COLLEAGUE_ID,
    title: 'Refactor billing webhooks',
    machineId: MACHINE_ID,
    userId: COLLEAGUE_USER_ID,
    isArchived: true,
    createdAt: '2026-12-24T11:00:00.000Z',
    lastMessageAt: 1_766_574_000_000,
  } as SessionMeta,
];

const meta: Meta = {
  title: 'Sessions/SideChatCloseAndDeleteProof',
  parameters: {
    layout: 'fullscreen',
  },
};

export default meta;
type Story = StoryObj;

export const SideChatCloseAndReopen: Story = {
  render: () => (
    <RealLoroHarness
      accountId={MEMBER_USER_ID}
      workspaceRole="member"
      sessions={SIDE_CHAT_SESSIONS}
      histories={SIDE_CHAT_HISTORIES}
      initialOpenSideChatId={SIDE_CHAT_ID}
    >
      <SessionDetailWithHistoryAccess sessionId={MAIN_SESSION_ID} />
    </RealLoroHarness>
  ),
};

export const ArchivePermissionsMember: Story = {
  render: () => (
    <RealLoroHarness accountId={MEMBER_USER_ID} workspaceRole="member" sessions={ARCHIVED_SESSIONS}>
      <ArchiveView />
    </RealLoroHarness>
  ),
};

export const ArchivePermissionsOwner: Story = {
  render: () => (
    <RealLoroHarness
      accountId={COLLEAGUE_USER_ID}
      workspaceRole="member"
      sessions={ARCHIVED_SESSIONS}
    >
      <ArchiveView />
    </RealLoroHarness>
  ),
};

const ADMIN_NO_ACCESS_READ_SHARED_IDS = [ARCHIVED_COLLEAGUE_ID] as const;

const OFFLINE_TERMINATE_RESULT = { success: false, error: 'Machine offline' } as const;

export const SideChatCloseWhileOffline: Story = {
  render: () => (
    <RealLoroHarness
      accountId={MEMBER_USER_ID}
      workspaceRole="member"
      sessions={SIDE_CHAT_SESSIONS}
      histories={SIDE_CHAT_HISTORIES}
      initialOpenSideChatId={SIDE_CHAT_ID}
      terminateResult={OFFLINE_TERMINATE_RESULT}
    >
      <SessionDetailWithHistoryAccess sessionId={MAIN_SESSION_ID} />
    </RealLoroHarness>
  ),
};

export const SideChatCloseSlowStopThenReopen: Story = {
  render: () => (
    <RealLoroHarness
      accountId={MEMBER_USER_ID}
      workspaceRole="member"
      sessions={SIDE_CHAT_SESSIONS}
      histories={SIDE_CHAT_HISTORIES}
      initialOpenSideChatId={SIDE_CHAT_ID}
      hangTerminate
    >
      <SessionDetailWithHistoryAccess sessionId={MAIN_SESSION_ID} />
    </RealLoroHarness>
  ),
};

const ARCHIVED_MAIN_WITH_SIDE_CHATS: readonly SessionMeta[] = [
  {
    id: MAIN_SESSION_ID,
    title: 'Archived checkout retry investigation',
    machineId: MACHINE_ID,
    userId: MEMBER_USER_ID,
    isArchived: true,
    createdAt: '2026-12-25T01:00:00.000Z',
    lastMessageAt: 1_766_624_400_000,
    lastReadAt: 1_766_624_500_000,
  } as SessionMeta,
  {
    id: SIDE_CHAT_ID,
    title: 'Open archived side chat',
    machineId: MACHINE_ID,
    userId: MEMBER_USER_ID,
    parentSessionId: MAIN_SESSION_ID,
    childSessionPlacement: 'side-panel',
    isArchived: true,
    createdAt: '2026-12-25T01:05:00.000Z',
    lastMessageAt: 1_766_624_700_000,
    lastReadAt: 1_766_624_700_000,
  } as SessionMeta,
  {
    id: SIDE_CHAT_CLOSED_ID,
    title: 'Closed archived side chat',
    machineId: MACHINE_ID,
    userId: MEMBER_USER_ID,
    parentSessionId: MAIN_SESSION_ID,
    childSessionPlacement: 'side-panel',
    isArchived: true,
    isTabClosed: true,
    createdAt: '2026-12-25T01:10:00.000Z',
    lastMessageAt: 1_766_625_000_000,
    lastReadAt: 1_766_625_000_000,
  } as SessionMeta,
];

const ARCHIVED_MAIN_SIDE_CHAT_HISTORIES: Record<string, SessionHistory[]> = {
  [MAIN_SESSION_ID]: SIDE_CHAT_HISTORIES[MAIN_SESSION_ID]!,
  [SIDE_CHAT_ID]: SIDE_CHAT_HISTORIES[SIDE_CHAT_ID]!,
  [SIDE_CHAT_CLOSED_ID]: buildSyntheticHistory(
    'Did we also check idempotency keys?',
    'Yes — idempotency keys are scoped per checkout attempt and remain valid across retries.',
    'side-closed'
  ),
};

export const ArchivedMainWithSideChats: Story = {
  render: () => (
    <RealLoroHarness
      accountId={MEMBER_USER_ID}
      workspaceRole="member"
      sessions={ARCHIVED_MAIN_WITH_SIDE_CHATS}
      histories={ARCHIVED_MAIN_SIDE_CHAT_HISTORIES}
      initialOpenSideChatId={SIDE_CHAT_ID}
    >
      <SessionDetailWithHistoryAccess sessionId={MAIN_SESSION_ID} />
    </RealLoroHarness>
  ),
};

export const ArchivePermissionsAdminNoMachineAccess: Story = {
  render: () => (
    <RealLoroHarness
      accountId={ADMIN_USER_ID}
      workspaceRole="admin"
      sessions={ARCHIVED_SESSIONS}
      hasMachineAccess={false}
      readSharedSessionIds={ADMIN_NO_ACCESS_READ_SHARED_IDS}
    >
      <ArchiveView />
    </RealLoroHarness>
  ),
};
