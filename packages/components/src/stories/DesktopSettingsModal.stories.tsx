import type { Meta, StoryObj } from '@storybook/react';
import { useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { Provider, createStore } from 'jotai';
import { useHydrateAtoms } from 'jotai/utils';
import {
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
  settingsSelectedMachineIdAtom,
  userAtom,
  currentWorkspaceIdAtom,
  currentWorkspaceSlugAtom,
} from '@/atoms';
import { joinRequestsAtom } from '@/atoms/member-join-standing';
import { runtimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { localAgentEnabledAtom } from '@/atoms/local-probe';
import { developerModeEnabledAtom, lodyAgentBetaEnabledAtom } from '@/atoms/settings';
import { installCloudHttpPort } from '@/lib/cloud-http-port';
import {
  AuthenticatedConvexContext,
  type AuthenticatedConvexContextValue,
} from '@/hooks/use-authenticated-convex';
import {
  AGENT_ROLE_VERSION,
  workspaceFlockKeys,
  getMachineRoomId,
  getLodyMachinePresenceKey,
  getServerNow,
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  type AgentRole,
  type MachineId,
  type WorkspaceId,
  type MachineMeta,
  type MachineMonitorSnapshot,
  type LodyPresenceInstanceId,
} from '@lody/shared';
import { PLATFORM_CAPABILITIES, type CloudApi } from '@lody/platform';
import { PlatformContext, usePlatform } from '@lody/platform/react';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import {
  workspaceContentModeAtom,
  type WorkspaceContentMode,
} from '@/atoms/workspace-content-mode';
import {
  lodyPresenceStatesAtom,
  lodyPresenceSyncStateAtom,
  lodyPresenceNowMsAtom,
} from '@/atoms/presence';

import type { SettingsTabId } from '@/components/settings/settings-tabs';
import { DesktopSettingsModal } from '@/components/settings/desktop-settings-modal';
import { RoutedStory, SettingsStoryProviders } from './settings-story-shell';
import { PromptShortcutRuntimeProvider } from '@/providers/prompt-shortcut-provider';
import type {
  PromptShortcut,
  PromptShortcutIndexEntry,
  PromptShortcutRuntime,
} from '@lody/shared/prompt-shortcuts';

/**
 * Desktop settings modal — the overlay that replaces the full-page settings route on
 * non-mobile viewports. These stories open it at low-dependency tabs (General / About);
 * Agent Roles uses a read-only catalog fixture; Machines uses an isolated runtime
 * fixture with the real page. Other runtime-heavy tabs need a live workspace.
 */
function OpenModalAt({
  tab,
  encrypted = false,
  someoneWaits = false,
  children,
}: {
  tab: SettingsTabId;
  encrypted?: boolean;
  /** Someone asked to join the encrypted workspace. */
  someoneWaits?: boolean;
  children: ReactNode;
}) {
  const descriptor: NonNullable<WorkspaceContentMode['descriptor']> = encrypted
    ? {
        workspaceId: 'settings-story-workspace',
        contentMode: 'e2ee',
        contentModeVersion: 1,
        genesisHash: 'ab'.repeat(32),
        cryptoOrgId: 'ab'.repeat(32),
        activation: 'control-only',
      }
    : {
        workspaceId: 'settings-story-workspace',
        contentMode: 'plaintext',
        contentModeVersion: 1,
      };
  useHydrateAtoms([
    [settingsDialogOpenAtom, true],
    [settingsActiveTabAtom, tab],
    [currentWorkspaceIdAtom, 'settings-story-workspace' as WorkspaceId],
    [currentWorkspaceSlugAtom, 'lody'],
    [userAtom, { id: 'settings-story-user', name: 'Zixuan Chen', email: 'zixuan@example.com' }],
    [
      workspaceContentModeAtom,
      {
        accountId: 'settings-story-user',
        workspaceId: 'settings-story-workspace',
        workspaceSlug: 'lody',
        descriptor,
      },
    ],
    [
      joinRequestsAtom,
      someoneWaits
        ? {
            accountId: 'settings-story-user',
            workspaceId: 'settings-story-workspace',
            items: [{ requestId: 'settings-story-request' } as never],
          }
        : null,
    ],
  ] as const);
  return <>{children}</>;
}

const storyRole: AgentRole = {
  v: AGENT_ROLE_VERSION,
  id: 'settings-story-role' as AgentRole['id'],
  ownerUserId: 'settings-story-user',
  visibility: 'private',
  name: 'Code Reviewer',
  emoji: '🔍',
  machineId: 'settings-story-machine' as AgentRole['machineId'],
  agentConfigId: 'settings-story-config' as AgentRole['agentConfigId'],
  runConfig: {},
  promptPrefix: 'Check correctness before style.',
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
};

// A read-only catalog fixture: no transport or real workspace writes.
const rolesStoryRuntime = (roles: readonly AgentRole[]) =>
  ({
    workspaceId: 'settings-story-workspace',
    workspaceSlug: 'lody',
    repo: {
      openFlockDoc: async () => ({
        flock: {
          scan: (options?: { prefix?: readonly unknown[] }) =>
            options?.prefix?.[0] === 'agentRole'
              ? roles.map((role) => ({ key: workspaceFlockKeys.agentRole(role.id), value: role }))
              : [],
          subscribe: () => () => {},
        },
        joinRoom: async () => ({ unsubscribe: () => {}, firstSyncedWithRemote: Promise.resolve() }),
      }),
    },
  }) as unknown as WorkspaceRuntime;

function RolesCatalogFixture({
  roles,
  children,
}: {
  roles: readonly AgentRole[];
  children: ReactNode;
}) {
  useHydrateAtoms([
    [runtimeAtom, rolesStoryRuntime(roles)],
    [userAtom, { id: storyRole.ownerUserId, name: 'Example user', email: 'user@example.com' }],
  ]);
  return <>{children}</>;
}

const storyPrompt = (patch: Partial<PromptShortcut>): PromptShortcut => ({
  v: 1,
  id: `story-prompt-${patch.slug ?? 'review-pr'}`,
  workspaceId: 'settings-story-workspace',
  ownerUserId: storyRole.ownerUserId,
  name: 'Review PR',
  slug: 'review-pr',
  description: 'Review the current diff as a pull request.',
  prompt: 'Review the current diff. Report correctness issues first, then style.',
  mentions: [],
  scope: {},
  revision: 'rev-1',
  createdAt: 0,
  updatedAt: 0,
  ...patch,
});

const storyPrompts: PromptShortcut[] = [
  storyPrompt({
    name: 'any-ui',
    slug: 'any-ui',
    description: '枚举 UI 形态',
  }),
  storyPrompt({
    name: 'create-intro-video',
    slug: 'create-intro-video',
    description: undefined,
  }),
  storyPrompt({
    name: 'CTFer',
    slug: 'ctfer',
    description: undefined,
  }),
  storyPrompt({
    name: 'Excalidraw 仙人',
    slug: 'excalidraw',
    description: '画成一张真正的 Excalidraw 示意图',
  }),
  storyPrompt({
    name: 'Fact Check',
    slug: 'fact-check',
    description: undefined,
  }),
  storyPrompt({
    name: '主动完成任务',
    slug: 'gogogo',
    description: '主动完成任务，而不是机械执行表面要求',
  }),
  storyPrompt({
    name: 'Release notes',
    slug: 'release-notes',
    description: 'Draft release notes from merged PRs since the last tag.',
    scope: { project: { kind: 'github', repository: 'lody-dev/lody' } },
  }),
  storyPrompt({}),
  storyPrompt({
    name: 'Check staging build',
    slug: 'staging-build',
    description: 'Inspect the latest deployment config before shipping.',
    mentions: [
      {
        start: 0,
        end: 13,
        label: '@package.json',
        target: {
          kind: 'file',
          project: { kind: 'github', repository: 'lody-dev/site' },
          path: 'package.json',
        },
      },
    ],
  }),
  storyPrompt({
    name: 'Team standup summary',
    slug: 'standup',
    ownerUserId: 'settings-story-teammate',
    description: 'Summarize yesterday’s merged work for the standup.',
  }),
  storyPrompt({
    name: 'Translate copy to Chinese',
    slug: 'translate-zh',
    description: 'Translate the selected UI strings, keeping product names in English.',
  }),
];

/**
 * The catalog boundary only: the real Prompts page, its list, the editor
 * dialog and the read-only view render on top of these entries.
 */
function PromptsCatalogFixture({
  prompts,
  children,
}: {
  prompts: readonly PromptShortcut[];
  children: ReactNode;
}) {
  useHydrateAtoms([
    [userAtom, { id: storyRole.ownerUserId, name: 'Example user', email: 'user@example.com' }],
  ]);
  const runtime = useMemo(() => {
    const entries: PromptShortcutIndexEntry[] = prompts.map(
      ({ prompt: _prompt, mentions, ...entry }) => ({
        ...entry,
        bodyDocId: entry.id,
        dependencySummary: mentions.map((mention) => mention.target),
      })
    );
    const snapshot = { entries, pendingIds: [], errors: {}, loading: false };
    return {
      workspaceId: 'settings-story-workspace',
      userId: storyRole.ownerUserId,
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
      read: async (entry: PromptShortcutIndexEntry) =>
        prompts.find((prompt) => prompt.id === entry.id)!,
      save: async () => {},
      remove: async () => {},
      retry: async () => {},
      prefetch: async () => {},
    } as unknown as PromptShortcutRuntime;
  }, [prompts]);
  return (
    <PromptShortcutRuntimeProvider runtime={runtime}>{children}</PromptShortcutRuntimeProvider>
  );
}

// Only data/transport boundaries are synthetic. The modal, navigation, machines
// page, accordion, monitor, recovery form and nested dialog are production components.
const previewWorkspaceId = 'settings-story-workspace' as WorkspaceId;
const previewOwnerId = 'settings-story-user';
const previewSourceId = 'windows-daemon-current' as MachineId;
const previewMachines: MachineMeta[] = [
  {
    id: previewSourceId,
    name: 'Windows 工作机',
    ownerUserId: previewOwnerId,
    os: 'Windows 11',
    cliVersion: '0.104.0',
    sessions: [],
    protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  },
  {
    id: 'windows-daemon-retired' as MachineId,
    name: 'Windows 工作机（重装前）',
    ownerUserId: previewOwnerId,
    os: 'Windows 11',
    cliVersion: '0.103.0',
    sessions: [],
  },
  {
    id: 'macbook-development' as MachineId,
    name: '开发用 MacBook',
    ownerUserId: previewOwnerId,
    os: 'macOS',
    cliVersion: '0.104.0',
    sessions: [],
  },
];
/** A teammate's shared machine, so the fleet list's Owner column names someone else. */
const previewTeammateId = 'settings-story-teammate';
const previewTeammateMachine: MachineMeta = {
  id: 'linux-build-server' as MachineId,
  name: 'Linux 构建服务器',
  ownerUserId: previewTeammateId,
  os: 'Ubuntu 24.04',
  cliVersion: '0.104.0',
  sessions: [],
};
const previewAccess = [
  ...previewMachines.map((machine) => ({
    machineId: machine.id,
    ownerUserId: previewOwnerId,
    sharedWithTeam: machine.id !== 'windows-daemon-retired',
    updatedAt: 1,
  })),
  {
    machineId: previewTeammateMachine.id,
    ownerUserId: previewTeammateId,
    sharedWithTeam: true,
    updatedAt: 1,
  },
];
const previewShare = (index: number, title: string, status: 'active' | 'revoked') => ({
  shareId: `settings-story-share-${index}`,
  rootSessionId: `settings-story-session-${index}`,
  publisherUserId: index === 2 ? 'settings-story-teammate' : 'settings-story-user',
  status,
  revision: 3 - index,
  credentialVersion: 1,
  title,
  createdAt: Date.parse('2026-11-2' + index + 'T09:00:00Z'),
  updatedAt: Date.parse('2026-11-2' + (index + 3) + 'T15:30:00Z'),
  totalBytes: 180_000 * (index + 1),
  conversationCount: index + 1,
  canManage: true,
  canRevoke: true,
});
const previewRepos = [
  {
    id: 101,
    repositoryId: 101,
    fullName: 'lody-dev/lody',
    repoFullName: 'lody-dev/lody',
    name: 'lody',
    private: true,
    enabled: true,
  },
  {
    id: 102,
    repositoryId: 102,
    fullName: 'lody-dev/site',
    repoFullName: 'lody-dev/site',
    name: 'site',
    private: false,
    enabled: true,
  },
];
const previewQueries: Record<string, unknown> = {
  'github:getWorkspaceRepositories': previewRepos.map(
    ({ id, fullName, name, private: isPrivate }) => ({
      id,
      fullName,
      name,
      private: isPrivate,
    })
  ),
  'github:listWorkspaceReposWithStatus': previewRepos.map(
    ({ repoFullName, name, repositoryId, private: isPrivate, enabled }) => ({
      repoFullName,
      name,
      repositoryId,
      private: isPrivate,
      enabled,
    })
  ),
  'sessionSharing:list': {
    page: [
      previewShare(0, '修复侧边栏未读状态', 'active'),
      previewShare(1, '设置页分组调研', 'active'),
      previewShare(2, 'Release checklist review', 'active'),
    ],
    isDone: true,
    continueCursor: '',
  },
  'workspaceJoinRequests:getOwnerState': {
    activeLink: null,
    pendingRequests: [],
    hasMorePendingRequests: false,
  },
  'machines:listVisibleMachines': previewAccess,
  'localProjects:listVisibleLocalProjects': [],
  'machineCredentials:getMachineCredentialState': { revocableCount: 1 },
  'machinePairing:listPendingMachinePairings': [],
  'feedback:listMine': [
    {
      id: 'k579a8f2c1b0e4d3',
      source: 'app',
      description: 'Electron 窗口分屏调整宽度后，左侧会话列表偶尔卡住无法滚动。',
      status: 'fixed',
      publicPrUrl: 'https://github.com/LodyAI/Lody/pull/4128',
      publicPrNumber: 4128,
      fixedInVersion: '0.114.0',
      note: null,
      hasDiagnostics: true,
      createdAt: Date.UTC(2026, 11, 18),
      updatedAt: Date.UTC(2026, 11, 20),
    },
    {
      id: 'k578c3d1a9f0e2b7',
      source: 'mcp',
      description:
        'lody_session_status_many 在批量查询离线机器时返回报错信息不够直观，建议直接提示机器离线。',
      status: 'in_progress',
      publicPrUrl: 'https://github.com/LodyAI/Lody/pull/4185',
      publicPrNumber: 4185,
      fixedInVersion: null,
      note: '正在完善离线状态错误码与文案。',
      hasDiagnostics: false,
      createdAt: Date.UTC(2026, 11, 19),
      updatedAt: Date.UTC(2026, 11, 20),
    },
    {
      id: 'k576e9a4b2c8d1f5',
      source: 'app',
      description: '开启端到端加密后希望支持服务端全局历史消息全文搜索。',
      status: 'wontfix',
      publicPrUrl: null,
      publicPrNumber: null,
      fixedInVersion: null,
      note: '出于端到端加密的零知识设计，服务端无法读取加密工作区内容，暂不支持云端全文搜索；本地索引搜索已在规划中。',
      hasDiagnostics: false,
      createdAt: Date.UTC(2026, 11, 15),
      updatedAt: Date.UTC(2026, 11, 16),
    },
    {
      id: 'k57a1b7e4d3c9f02',
      source: 'mcp',
      description: '支持在设置页直接查看自己所有历史反馈与修复版本。',
      status: 'open',
      publicPrUrl: null,
      publicPrNumber: null,
      fixedInVersion: null,
      note: null,
      hasDiagnostics: false,
      createdAt: Date.UTC(2026, 11, 21),
      updatedAt: Date.UTC(2026, 11, 21),
    },
  ],
};
/** Nothing is shared: every machine is the owner's private machine. */
const privatePreviewQueries: Record<string, unknown> = {
  ...previewQueries,
  'machines:listVisibleMachines': previewAccess
    .filter((access) => access.ownerUserId === previewOwnerId)
    .map((access) => ({ ...access, sharedWithTeam: false })),
};
const createPreviewCloudApi = (queries: Record<string, unknown>): CloudApi => ({
  useQuery: (operation, args) => (args === 'skip' ? undefined : (queries[operation.name] as never)),
  useMutation: () => async () => {
    throw new Error('预览不会更改真实机器。');
  },
  useAction: () => async () => {
    throw new Error('预览不会更改真实机器。');
  },
});
const previewCloudApi = createPreviewCloudApi(previewQueries);
const privatePreviewCloudApi = createPreviewCloudApi(privatePreviewQueries);

function MachinesCatalogFixture({
  allPrivate = false,
  initialSelectedMachineId = previewSourceId,
  tab = 'machines',
  encrypted = false,
  empty = false,
}: {
  /** The page to open over the machine fixture (Machines, Projects or AI Providers). */
  tab?: SettingsTabId;
  allPrivate?: boolean;
  initialSelectedMachineId?: MachineId | null;
  /** An encrypted workspace, with a host that can turn on agents on this computer. */
  encrypted?: boolean;
  /** No machine is connected. */
  empty?: boolean;
}) {
  useLayoutEffect(() => {
    const originalFetch = window.fetch;
    const previewFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://settings-preview.invalid/')) {
        return Promise.resolve(
          url.endsWith('/api/cli/latest-version')
            ? Response.json({ packageName: 'lody', latestVersion: '0.104.0' })
            : Response.json(
                { error: 'Preview only: no real machine is connected.' },
                { status: 503 }
              )
        );
      }
      return originalFetch(input, init);
    };
    const release = installCloudHttpPort({
      authBaseUrl: 'https://settings-preview.invalid',
      serverBaseUrl: null,
    });
    window.fetch = previewFetch;
    return () => {
      if (window.fetch === previewFetch) window.fetch = originalFetch;
      release();
    };
  }, []);
  const parent = usePlatform();
  const platform = useMemo(
    () => ({
      ...parent,
      kind: 'cloud' as const,
      cloudApi: allPrivate ? privatePreviewCloudApi : previewCloudApi,
      // Partial host: only what turning agents on and connecting a machine asks for.
      ...(encrypted && {
        e2eeWorkspaces: {
          runtime: {
            status: async () => ({ hasDeviceCredential: true }),
            prepareLocalAgent: async () => ({
              pairingSessionId: 'preview',
              protection: 'file',
              admitted: false,
            }),
            admitLocalAgent: async () => ({ admitted: true, ready: true }),
            beginRemoteMachinePairing: async () => {},
            inspectRemoteMachinePairing: async () => {},
            approveRemoteMachinePairing: async () => {},
            cancelRemoteMachinePairing: async () => {},
          },
        } as never,
      }),
    }),
    [parent, allPrivate, encrypted]
  );
  const [store] = useState(() => {
    const next = createStore();
    const snapshot = (machineId: MachineId): MachineMonitorSnapshot => ({
      kind: 'snapshot',
      protocolVersion: 1,
      machineId,
      instanceId: 'storybook',
      updatedAtMs: getServerNow(),
      sampleWindowMs: 2000,
      platform: 'win32',
      cpuLogicalCores: 12,
      deviceCpuCores: 0.12,
      effectiveMemoryBytes: 32 * 1024 ** 3,
      availableMemoryBytes: 24 * 1024 ** 3,
      sessionAccounting: 'process-tree',
      cliControlPlane: {
        memoryBytes: 184 * 1024 ** 2,
        cpuCores: 0.08,
        cpuPercentOfMachine: 0.7,
        processCount: 1,
        memoryKind: 'physical-footprint',
        quality: 'exact-process',
      },
      sessionsAggregate: {
        memoryBytes: 0,
        cpuCores: 0,
        cpuPercentOfMachine: 0,
        processCount: 0,
        memoryKind: 'physical-footprint-sum',
        quality: 'estimated-tree',
      },
      sessions: [],
      sessionsTruncated: false,
      warnings: [],
    });
    const binding = {
      firstSyncedWithRemote: Promise.resolve(),
      getSyncState: () => 'synced',
      subscribeSyncState: () => () => {},
    };
    const runtime = {
      workspaceId: previewWorkspaceId,
      workspaceSlug: 'lody',
      contentMode: encrypted ? 'e2ee' : 'plaintext',
      accountId: previewOwnerId,
      repo: {
        openFlockDoc: async () => ({
          flock: { scan: () => [], subscribe: () => () => {} },
          joinRoom: async () => ({
            unsubscribe: () => {},
            transportIds: () => ['local'],
            subscription: () => binding,
          }),
        }),
        getDocMeta: async (id: string) => {
          const meta = next.get(machineMetaCacheAtom)[id];
          return meta ? { meta } : undefined;
        },
      },
      writer: {
        upsertDocMeta: async (id: string, patch: Partial<MachineMeta>) =>
          next.set(machineMetaCacheAtom, (cache) => ({
            ...cache,
            [id]: { ...cache[id], ...patch } as MachineMeta,
          })),
        deleteDoc: async (id: string) =>
          next.set(machineMetaCacheAtom, (cache) =>
            Object.fromEntries(Object.entries(cache).filter(([key]) => key !== id))
          ),
      },
      sendControl: () => {},
      waitForMachineStatusResponse: async (machineId: MachineId) => ({
        type: 'machine/status_response',
        machineId,
        success: true,
        lifecycle: { launchMode: 'daemon', canRemoteRestart: true, canRemoteUpgrade: false },
      }),
      subscribeMachineMonitor: (
        machineId: MachineId,
        listener: (value: MachineMonitorSnapshot) => void
      ) => {
        listener(snapshot(machineId));
        return () => {};
      },
      forceMachineMonitorSample: () => {},
    } as unknown as WorkspaceRuntime;
    next.set(runtimeAtom, runtime);
    next.set(currentWorkspaceIdAtom, previewWorkspaceId);
    next.set(currentWorkspaceSlugAtom, 'lody');
    next.set(workspaceContentModeAtom, {
      accountId: previewOwnerId,
      workspaceId: previewWorkspaceId,
      workspaceSlug: 'lody',
      descriptor: {
        workspaceId: previewWorkspaceId,
        contentMode: 'plaintext',
        contentModeVersion: 1,
      },
    });
    next.set(userAtom, { id: previewOwnerId, name: '示例用户', email: 'preview@example.com' });
    next.set(settingsDialogOpenAtom, true);
    next.set(settingsActiveTabAtom, tab);
    next.set(settingsSelectedMachineIdAtom, initialSelectedMachineId);
    next.set(
      machineMetaCacheAtom,
      Object.fromEntries(
        (empty ? [] : [...previewMachines, ...(allPrivate ? [] : [previewTeammateMachine])]).map(
          (machine) => [getMachineRoomId(machine.id), machine]
        )
      )
    );
    next.set(localAgentEnabledAtom, encrypted);
    next.set(lodyPresenceSyncStateAtom, 'synced');
    next.set(lodyPresenceNowMsAtom, getServerNow());
    next.set(
      lodyPresenceStatesAtom,
      Object.fromEntries(
        [previewSourceId, 'macbook-development' as MachineId, previewTeammateMachine.id].map(
          (machineId) => [
            getLodyMachinePresenceKey(machineId, 'preview' as LodyPresenceInstanceId),
            {
              kind: 'machine',
              machineId,
              instanceId: 'preview' as LodyPresenceInstanceId,
              updatedAt: getServerNow(),
            },
          ]
        )
      )
    );
    return next;
  });
  return (
    <PlatformContext.Provider value={platform}>
      <AuthenticatedConvexContext.Provider value={signedInConvexAuth}>
        <Provider store={store}>
          <DesktopSettingsModal />
        </Provider>
      </AuthenticatedConvexContext.Provider>
    </PlatformContext.Provider>
  );
}

/** The Lody Agent page only exists while the Lody Agent feature is on. */
function LodyAgentEnabled({ children }: { children: ReactNode }) {
  useHydrateAtoms([
    [developerModeEnabledAtom, true],
    [lodyAgentBetaEnabledAtom, true],
  ]);
  return <>{children}</>;
}

/** The hosted product's platform: cloud kind with a read-only preview CloudApi. */
function CloudPreviewPlatform({
  children,
  queriesOverride,
}: {
  children: ReactNode;
  queriesOverride?: Record<string, unknown>;
}) {
  const parent = usePlatform();
  const cloudApi = useMemo(
    () =>
      queriesOverride
        ? createPreviewCloudApi({ ...previewQueries, ...queriesOverride })
        : previewCloudApi,
    [queriesOverride]
  );
  const platform = useMemo(
    () => ({ ...parent, kind: 'cloud' as const, cloudApi }),
    [parent, cloudApi]
  );
  return (
    <PlatformContext.Provider value={platform}>
      <AuthenticatedConvexContext.Provider value={signedInConvexAuth}>
        {children}
      </AuthenticatedConvexContext.Provider>
    </PlatformContext.Provider>
  );
}

/** A signed-in session, as the hosted product has once settings can open. */
const signedInConvexAuth: AuthenticatedConvexContextValue = {
  authSessionId: 'settings-story-session',
  isAuthenticated: true,
  isLoading: false,
  isRecovering: false,
  confirmedUnauthenticated: false,
  claimAutomaticCommand: () => false,
  requestAuthRecovery: () => {},
};

function SettingsModalStory({
  tab,
  roles = [storyRole],
  prompts = storyPrompts,
  solo = false,
  noneShared = false,
  machinesListOnly = false,
  noMachines = false,
  encrypted = false,
  someoneWaits = false,
  queriesOverride,
}: {
  tab: SettingsTabId;
  roles?: readonly AgentRole[];
  prompts?: readonly PromptShortcut[];
  /** The workspace has no other members. */
  solo?: boolean;
  /** No machine is shared with the workspace. */
  noneShared?: boolean;
  /** Start on the Machines fleet list instead of opening a specific machine detail. */
  machinesListOnly?: boolean;
  noMachines?: boolean;
  encrypted?: boolean;
  someoneWaits?: boolean;
  queriesOverride?: Record<string, unknown>;
}) {
  return (
    <SettingsStoryProviders
      multiMember={
        (tab === 'machines' && !solo) || tab === 'agents' || tab === 'people' || tab === 'workspace'
      }
      capabilities={PLATFORM_CAPABILITIES}
    >
      <RoutedStory>
        {tab === 'machines' || tab === 'agents' ? (
          <MachinesCatalogFixture
            tab={tab}
            allPrivate={solo || noneShared}
            initialSelectedMachineId={
              machinesListOnly || tab !== 'machines' ? null : previewSourceId
            }
            encrypted={encrypted}
            empty={noMachines}
          />
        ) : (
          <CloudPreviewPlatform queriesOverride={queriesOverride}>
            <Provider>
              <OpenModalAt tab={tab} encrypted={encrypted} someoneWaits={someoneWaits}>
                {tab === 'agent-roles' ? (
                  <RolesCatalogFixture roles={roles}>
                    <DesktopSettingsModal />
                  </RolesCatalogFixture>
                ) : tab === 'prompt-shortcuts' ? (
                  <PromptsCatalogFixture prompts={prompts}>
                    <DesktopSettingsModal />
                  </PromptsCatalogFixture>
                ) : tab === 'lody-agent' ? (
                  <LodyAgentEnabled>
                    <DesktopSettingsModal />
                  </LodyAgentEnabled>
                ) : (
                  <DesktopSettingsModal />
                )}
              </OpenModalAt>
            </Provider>
          </CloudPreviewPlatform>
        )}
      </RoutedStory>
    </SettingsStoryProviders>
  );
}

const meta = {
  title: 'Settings/DesktopSettingsModal',
  component: DesktopSettingsModal,
  parameters: {
    layout: 'fullscreen',
  },
} satisfies Meta<typeof DesktopSettingsModal>;

export default meta;
type Story = StoryObj<typeof meta>;

export const PreferencesTab: Story = {
  render: () => <SettingsModalStory tab="preferences" />,
};

export const AboutTab: Story = {
  render: () => <SettingsModalStory tab="about" />,
};

/** Unbinding waits for the row: hover or focus a row to see it. Caps read at 12px. */
export const KeyboardShortcutsTab: Story = {
  render: () => <SettingsModalStory tab="keyboard-shortcuts" />,
};

/** An empty catalog: what is missing, what a server is for, and the add action. */
export const McpEmptyTab: Story = {
  render: () => <SettingsModalStory tab="mcp" />,
};

export const AgentRolesTab: Story = {
  render: () => <SettingsModalStory tab="agent-roles" />,
};

/** No Roles yet: the list names what is missing, what a Role is for, and the add action. */
export const AgentRolesEmptyTab: Story = {
  render: () => <SettingsModalStory tab="agent-roles" roles={[]} />,
};

/** Settings → Lody Agent, drawn with the Harness controls. */
export const LodyAgentTab: Story = {
  render: () => <SettingsModalStory tab="lody-agent" />,
};

export const DarkModePreferencesTab: Story = {
  render: () => (
    <div className="dark">
      <SettingsModalStory tab="preferences" />
    </div>
  ),
};

/** Full production modal on the Machines fleet list (Option B). */
export const MachinesFleetList: Story = {
  render: () => <SettingsModalStory tab="machines" machinesListOnly />,
};

/** Full production modal with synthetic data; run Storybook with VITE_LODY_PLATFORM=cloud. */
export const MachinesIdentityRecovery: Story = {
  render: () => <SettingsModalStory tab="machines" />,
};

/** A workspace without other members: every machine is private, and all of them are
 * listed on the page rather than set apart as "your private machines". */
export const MachinesSoloWorkspace: Story = {
  render: () => <SettingsModalStory tab="machines" solo />,
};

/** A team workspace where the owner has shared nothing yet: the list says so rather
 * than claiming no machine is connected. */
export const MachinesNoneShared: Story = {
  render: () => <SettingsModalStory tab="machines" noneShared />,
};

/** The desktop app, whose agents run no workspace that this story opens. */
const agentsOffHere = () => {
  window.__LODY_ELECTRON__ = true;
  window.ipc = {
    invoke: async (channel) =>
      channel === 'cli.getState'
        ? { phase: 'running', localAgentEnabled: true, runtime: { connectedWorkspaces: [] } }
        : undefined,
    on: () => () => {},
    send: () => {},
  };
  return () => {
    delete window.__LODY_ELECTRON__;
    delete window.ipc;
  };
};

/** An encrypted workspace with other machines, while this computer runs no agents for it: they
 * can be turned on here after Hide on Home, too. */
export const MachinesAgentsOff: Story = {
  beforeEach: agentsOffHere,
  render: () => <SettingsModalStory tab="machines" solo encrypted machinesListOnly />,
};

/** The same before any machine runs agents. */
export const MachinesAgentsOffEmpty: Story = {
  beforeEach: agentsOffHere,
  render: () => <SettingsModalStory tab="machines" solo encrypted noMachines machinesListOnly />,
};

export const PromptsTab: Story = {
  render: () => <SettingsModalStory tab="prompt-shortcuts" />,
};

export const DarkModePromptsTab: Story = {
  render: () => (
    <div className="dark">
      <SettingsModalStory tab="prompt-shortcuts" />
    </div>
  ),
};

export const PromptsEmptyTab: Story = {
  render: () => <SettingsModalStory tab="prompt-shortcuts" prompts={[]} />,
};

/** Workspace › General: name and icon, Sharing & export rows, danger zone. */
export const WorkspaceGeneralTab: Story = {
  render: () => <SettingsModalStory tab="workspace" />,
};

/** An encrypted workspace adds Encryption to the Workspace group. */
export const EncryptedWorkspaceGeneralTab: Story = {
  render: () => <SettingsModalStory tab="workspace" encrypted />,
};

/** Someone asked to join: Members carries the same dot as the gear. */
export const SomeoneWaitsToJoin: Story = {
  render: () => <SettingsModalStory tab="workspace" encrypted someoneWaits />,
};

/** Workspace › Members: the member list, invitations and the invite action. */
export const MembersTab: Story = {
  render: () => <SettingsModalStory tab="people" />,
};

/** Workspace › Projects, ending in the GitHub connection row. */
export const ProjectsTab: Story = {
  render: () => <SettingsModalStory tab="projects" />,
};

/** Agent › AI Providers (formerly Agents). */
export const AiProvidersTab: Story = {
  render: () => <SettingsModalStory tab="agents" />,
};

/** Projects › GitHub connection, a sub-page titled under its parent. */
export const GitHubConnectionTab: Story = {
  render: () => <SettingsModalStory tab="github" />,
};

/** General › Shared links, a sub-page titled under its parent. */
export const SharedLinksTab: Story = {
  render: () => <SettingsModalStory tab="shares" />,
};

/** Settings → Feedback: unified history of App and MCP feedback with fix status. */
export const FeedbackTab: Story = {
  render: () => <SettingsModalStory tab="feedback" />,
};

export const DarkModeFeedbackTab: Story = {
  render: () => (
    <div className="dark">
      <SettingsModalStory tab="feedback" />
    </div>
  ),
};

export const FeedbackEmptyTab: Story = {
  render: () => <SettingsModalStory tab="feedback" queriesOverride={{ 'feedback:listMine': [] }} />,
};
