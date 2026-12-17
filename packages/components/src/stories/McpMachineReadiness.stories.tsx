import type { Meta, StoryObj } from '@storybook/react';
import * as stylex from '@stylexjs/stylex';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Provider, createStore } from 'jotai';
import { ArrowUp } from 'lucide-react';
import {
  OFFICIAL_MCP_TEMPLATES,
  createMcpServerFromOfficialTemplate,
  getLodyMachinePresenceKey,
  getMachineFlockDocId,
  getMachineRoomId,
  getServerNow,
  getWorkspaceFlockDocId,
  machineFlockKeys,
  mcpConnectionFingerprint,
  workspaceFlockKeys,
  type LodyPresenceInstanceId,
  type MachineId,
  type MachineMeta,
  type McpAuthenticationResult,
  type McpMachineReadiness,
  type McpServerId,
  type WorkspaceId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import {
  currentWorkspaceIdAtom,
  currentWorkspaceSlugAtom,
  settingsActionIntentAtom,
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
  userAtom,
} from '@/atoms';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { localProbeResultAtom } from '@/atoms/local-probe';
import {
  lodyPresenceNowMsAtom,
  lodyPresenceStatesAtom,
  lodyPresenceSyncStateAtom,
} from '@/atoms/presence';
import { runtimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { ChatComposer } from '@/components/chat/chat-composer';
import {
  McpSendAttentionDialog,
  type McpSendAttentionRequest,
} from '@/components/chat/mcp-send-attention';
import { DesktopSettingsModal } from '@/components/settings/desktop-settings-modal';
import { useSessionMcpSelection } from '@/hooks/use-session-mcp-selection';
import type { ComposerInputElement } from '@/ui/mention/composer-input';
import { RoutedStory, SettingsStoryProviders } from './settings-story-shell';

/*
 * One PostHog entry seen from three of the viewer's machines. Only the data
 * boundary is synthetic: the workspace catalog and each machine's published
 * readiness are served from in-memory Flock rows, presence marks the Linux box
 * offline, and the local daemon answers status and tool listings for the Mac.
 * Settings, the composer's MCP menu, the selection hook and the send prompt are
 * the production components. No real account, credential or machine is used.
 */

const workspaceId = 'mcp-story-workspace' as WorkspaceId;
const viewerId = 'mcp-story-user';
const MAC = 'mcp-story-mac' as MachineId;
const TONBO = 'mcp-story-tonbo' as MachineId;
const LINUX = 'mcp-story-linux' as MachineId;
const capabilities = { mcpToolDiscovery: 1, mcpLocalAuthentication: 2, schedules: 4 };
const machines: MachineMeta[] = [
  { id: MAC, name: 'Mac', ownerUserId: viewerId, os: 'darwin', cliVersion: '1.0.0', sessions: [] },
  {
    id: TONBO,
    name: 'Tonbo',
    ownerUserId: viewerId,
    os: 'linux',
    cliVersion: '1.0.0',
    sessions: [],
  },
  {
    id: LINUX,
    name: 'Linux 构建机',
    ownerUserId: viewerId,
    os: 'linux',
    cliVersion: '1.0.0',
    sessions: [],
  },
].map((machine) => ({ ...machine, protocolCapabilities: capabilities }));

const template = (id: string) => {
  const found = OFFICIAL_MCP_TEMPLATES.find((entry) => entry.id === id);
  if (!found) throw new Error(`Unknown official MCP template ${id}`);
  return found;
};
const entry = (id: string, enabledByDefault = false) =>
  createMcpServerFromOfficialTemplate(template(id), {
    id: `story-${id}` as McpServerId,
    now: 1,
    enabledByDefault,
    createdBy: viewerId,
  });
const servers: WorkspaceMcpServerMeta[] = [
  entry('posthog', true),
  entry('linear', true),
  entry('context7'),
  entry('notion'),
];
const [posthog, linear, context7, notion] = servers as [
  WorkspaceMcpServerMeta,
  WorkspaceMcpServerMeta,
  WorkspaceMcpServerMeta,
  WorkspaceMcpServerMeta,
];

type Observation = Pick<McpMachineReadiness, 'state' | 'toolCount'> & { ageMs?: number };
const MINUTE = 60_000;
/** What each machine's own daemon last published, per entry. */
const observations: Record<MachineId, Record<string, Observation>> = {
  [MAC]: {
    [posthog.id]: { state: 'ready', toolCount: 12, ageMs: 4 * MINUTE },
    [linear.id]: { state: 'ready', toolCount: 23, ageMs: 2 * 60 * MINUTE },
    [context7.id]: { state: 'ready', toolCount: 2, ageMs: 30 * MINUTE },
  },
  [TONBO]: {
    [posthog.id]: { state: 'authorization_required' },
    [linear.id]: { state: 'ready', toolCount: 23, ageMs: 50 * MINUTE },
  },
  [LINUX]: {
    [posthog.id]: { state: 'ready', toolCount: 12, ageMs: 3 * 24 * 60 * MINUTE },
  },
};

const localStatus: Record<string, McpAuthenticationResult> = {
  [posthog.id]: {
    type: 'mcp/authentication',
    status: 'authorized',
    hasCredentials: true,
    mode: 'oauth',
  },
  [linear.id]: {
    type: 'mcp/authentication',
    status: 'authorized',
    hasCredentials: true,
    mode: 'oauth',
  },
  [notion.id]: {
    type: 'mcp/authentication',
    status: 'required',
    hasCredentials: false,
    mode: 'oauth',
    reason: 'expired',
  },
};

const posthogTools = [
  { name: 'insights-query', description: 'Run a trends or funnel query against a project.' },
  { name: 'feature-flags-list', description: 'List feature flags and their rollout.' },
  { name: 'errors-list', description: 'List recent error tracking issues.' },
];

type Row = { key: unknown[]; value: unknown };
const prefixMatches = (key: readonly unknown[], prefix?: readonly unknown[]) =>
  !prefix || prefix.every((part, index) => key[index] === part);
const flockOf = (rows: Row[]) => ({
  scan: (options?: { prefix?: readonly unknown[] }) =>
    rows.filter((row) => prefixMatches(row.key, options?.prefix)),
  subscribe: () => () => {},
  version: () => ({}),
});

function readinessRows(machineId: MachineId, now: number): Row[] {
  return Object.entries(observations[machineId] ?? {}).flatMap(([serverId, observed]) => {
    const server = servers.find((candidate) => candidate.id === serverId);
    if (!server) return [];
    const value: McpMachineReadiness = {
      v: 1,
      fingerprint: mcpConnectionFingerprint(server.connection),
      state: observed.state,
      ...(observed.toolCount !== undefined ? { toolCount: observed.toolCount } : {}),
      observedAt: now - (observed.ageMs ?? MINUTE),
    };
    return [{ key: machineFlockKeys.mcpReadiness(server.id as McpServerId), value }];
  });
}

function createRuntime(now: number): WorkspaceRuntime {
  const binding = {
    firstSyncedWithRemote: Promise.resolve(),
    getSyncState: () => 'synced',
    subscribeSyncState: () => () => {},
  };
  const docs = new Map<string, ReturnType<typeof flockOf>>([
    [
      getWorkspaceFlockDocId(workspaceId),
      flockOf(
        servers.map((server) => ({
          key: workspaceFlockKeys.mcpServer(server.id as McpServerId),
          value: server,
        }))
      ),
    ],
    ...machines.map(
      (machine) =>
        [
          getMachineFlockDocId(workspaceId, machine.id),
          flockOf(readinessRows(machine.id, now)),
        ] as const
    ),
  ]);
  return {
    workspaceId,
    workspaceSlug: 'lody',
    contentMode: 'plaintext',
    accountId: viewerId,
    repo: {
      openFlockDoc: async (docId: string) => ({
        flock: docs.get(docId) ?? flockOf([]),
        joinRoom: async () => ({
          unsubscribe: () => {},
          firstSyncedWithRemote: Promise.resolve(),
          transportIds: () => ['local'],
          subscription: () => binding,
        }),
      }),
      getDocMeta: async () => undefined,
    },
    requestLocalMcpAuthentication: async (
      _machineId: MachineId,
      request: { server: WorkspaceMcpServerMeta }
    ): Promise<McpAuthenticationResult> =>
      localStatus[request.server.id] ?? {
        type: 'mcp/authentication',
        status: 'not_required',
        hasCredentials: false,
      },
    requestLocalMcpTools: async (_machineId: MachineId, server: WorkspaceMcpServerMeta) => {
      if (server.id === posthog.id) return { tools: posthogTools };
      throw new Error('Preview only.');
    },
  } as unknown as WorkspaceRuntime;
}

function createFixtureStore({
  settingsServerId,
  settingsOpen,
}: {
  settingsServerId?: McpServerId;
  settingsOpen: boolean;
}) {
  const store = createStore();
  const now = getServerNow();
  store.set(runtimeAtom, createRuntime(now));
  store.set(currentWorkspaceIdAtom, workspaceId);
  store.set(currentWorkspaceSlugAtom, 'lody');
  store.set(workspaceContentModeAtom, {
    accountId: viewerId,
    workspaceId,
    workspaceSlug: 'lody',
    descriptor: { workspaceId, contentMode: 'plaintext', contentModeVersion: 1 },
  });
  store.set(userAtom, { id: viewerId, name: '示例用户', email: 'preview@example.com' });
  store.set(localProbeResultAtom, { ok: true, machineId: MAC } as never);
  store.set(
    machineMetaCacheAtom,
    Object.fromEntries(machines.map((machine) => [getMachineRoomId(machine.id), machine]))
  );
  // Mac and Tonbo are online; the Linux box is not.
  store.set(lodyPresenceSyncStateAtom, 'synced');
  store.set(lodyPresenceNowMsAtom, now);
  store.set(
    lodyPresenceStatesAtom,
    Object.fromEntries(
      [MAC, TONBO].map((machineId) => [
        getLodyMachinePresenceKey(machineId, 'story' as LodyPresenceInstanceId),
        {
          kind: 'machine',
          machineId,
          instanceId: 'story' as LodyPresenceInstanceId,
          updatedAt: now,
        },
      ])
    )
  );
  if (settingsOpen) {
    store.set(settingsDialogOpenAtom, true);
    store.set(settingsActiveTabAtom, 'mcp');
  }
  if (settingsServerId)
    store.set(settingsActionIntentAtom, {
      id: 1,
      action: { kind: 'settings', tab: 'mcp', serverId: settingsServerId },
    });
  return store;
}

function Fixture({
  settingsServerId,
  settingsOpen = false,
  children,
}: {
  settingsServerId?: McpServerId;
  settingsOpen?: boolean;
  children: ReactNode;
}) {
  const [store] = useState(() => createFixtureStore({ settingsServerId, settingsOpen }));
  return (
    <SettingsStoryProviders multiMember>
      <RoutedStory>
        <Provider store={store}>{children}</Provider>
      </RoutedStory>
    </SettingsStoryProviders>
  );
}

const layout = stylex.create({
  page: {
    display: 'flex',
    minHeight: '100vh',
    flexDirection: 'column',
    justifyContent: 'flex-end',
    backgroundColor: 'hsl(var(--background) / 1)',
    paddingInline: 'calc(var(--spacing) * 6)',
    paddingBottom: 'calc(var(--spacing) * 8)',
  },
  column: { marginInline: 'auto', width: '100%', maxWidth: '44rem' },
});

/**
 * A conversation on Tonbo with PostHog and Linear selected, as the composer
 * shows it: the "+" menu names the machine and each server's state there, and
 * Send asks first when a selected server cannot load.
 */
function TonboComposer({ attentionOnMount = false }: { attentionOnMount?: boolean }) {
  const selection = useSessionMcpSelection([posthog.id, linear.id] as McpServerId[], {
    existingSession: true,
    scopeKey: 'story-session',
    defaultsTarget: { project: null, machineId: TONBO },
  });
  const promptRef = useRef<ComposerInputElement | null>(null);
  const [prompt, setPrompt] = useState('看看昨天注册漏斗有没有异常');
  const [request, setRequest] = useState<McpSendAttentionRequest | null>(null);
  const [sent, setSent] = useState<readonly string[] | null>(null);
  const send = (ids: readonly McpServerId[], acknowledged = false) => {
    const issues = selection.attention?.issuesFor(ids) ?? [];
    if (!acknowledged && issues.length > 0 && selection.attention) {
      setRequest({ machineName: selection.attention.machineName, issues });
      return;
    }
    setSent(ids);
  };
  const shown = useRef(false);
  const issueCount = selection.attention?.issuesFor(selection.selectedIds).length ?? 0;
  useEffect(() => {
    if (!attentionOnMount || shown.current || issueCount === 0) return;
    shown.current = true;
    send(selection.selectedIds);
  });
  const without = useMemo(() => {
    const blocked = new Set(request?.issues.map((issue) => issue.serverId));
    return selection.selectedIds.filter((id) => !blocked.has(id));
  }, [request, selection.selectedIds]);
  return (
    <div {...stylex.props(layout.page)}>
      <div {...stylex.props(layout.column)}>
        <ChatComposer
          variant="session"
          promptRef={promptRef}
          promptValue={sent ? '' : prompt}
          onPromptChange={setPrompt}
          promptRows={3}
          mcp={selection.menu}
          onAttachmentAddClick={() => undefined}
          primaryAction={
            <Button icon aria-label="Send" onClick={() => send(selection.selectedIds)}>
              <ArrowUp size={16} />
            </Button>
          }
          autoResize
          maxRows={11}
        />
      </div>
      <McpSendAttentionDialog
        request={request}
        onCancel={() => setRequest(null)}
        onOpenSettings={() => setRequest(null)}
        onWithout={() => {
          setRequest(null);
          send(without, true);
        }}
        onContinue={() => {
          setRequest(null);
          send(selection.selectedIds, true);
        }}
      />
    </div>
  );
}

const meta = {
  title: 'Settings/MCP machine readiness',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** Settings → MCP: shared definitions, each with its state on Mac, Tonbo and the offline Linux box. */
export const SettingsOverview: Story = {
  render: () => (
    <Fixture settingsOpen>
      <DesktopSettingsModal />
    </Fixture>
  ),
};

/** PostHog's editor: which machine holds a sign-in, what that proves, and how Tonbo signs in. */
export const PostHogMachines: Story = {
  render: () => (
    <Fixture settingsOpen settingsServerId={posthog.id as McpServerId}>
      <DesktopSettingsModal />
    </Fixture>
  ),
};

/** A Tonbo conversation's composer; open "+" → MCP to see the selection on Tonbo. */
export const ComposerOnTonbo: Story = {
  render: () => (
    <Fixture>
      <TonboComposer />
    </Fixture>
  ),
};

/** Send with PostHog selected while Tonbo has no PostHog sign-in. */
export const SendAttentionOnTonbo: Story = {
  render: () => (
    <Fixture>
      <TonboComposer attentionOnMount />
    </Fixture>
  ),
};
