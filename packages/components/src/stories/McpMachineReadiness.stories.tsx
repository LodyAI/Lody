import type { Meta, StoryObj } from '@storybook/react';
import * as stylex from '@stylexjs/stylex';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Provider, createStore, useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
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
  type AgentConfigMeta,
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
import { useMcpTargetAvailability } from '@/hooks/use-mcp-target-availability';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { AttachmentAddMenu } from '@/components/chat/attachment-add-menu';
import { ScheduleForm } from '@/components/schedules/schedule-view';
import { buildScheduleMcpMenu } from '@/components/schedules/schedule-mcp-menu';
import { collectScheduleSaveIssues } from '@/components/schedules/schedule-save-blockers';
import { FieldIssueMark } from '@/components/schedules/schedule-field-issue-mark';
import { DesktopMachineMenu } from '@/components/sessions/desktop-run-config-menu';
import type { ComposerInputElement } from '@/ui/mention/composer-input';
import { RoutedStory, SettingsStoryProviders } from './settings-story-shell';

/*
 * One PostHog entry seen from three of the viewer's machines. Only the data
 * boundary is synthetic: the workspace catalog and each machine's published
 * readiness are served from in-memory Flock rows, presence marks the Linux box
 * offline, and the local daemon answers status and tool listings for the Mac.
 * Settings, the composer's MCP menu, the selection hook, the schedule editor's
 * MCP menu and save rule, and the send prompt are the production components.
 * No real account, credential or machine is used.
 *
 * Tonbo comes in two shapes. "Rust" is what a Rust daemon registers today: its
 * exact protocol capabilities (no `mcpToolDiscovery`, no
 * `mcpLocalAuthentication`, `schedules` v3) and no `mcpReadiness` rows. The
 * "simulated" Tonbo is named "Tonbo（模拟）" and advertises the Node CLI's MCP
 * capabilities, to show the states a reporting machine would produce.
 */

const workspaceId = 'mcp-story-workspace' as WorkspaceId;
const viewerId = 'mcp-story-user';
const MAC = 'mcp-story-mac' as MachineId;
const TONBO = 'mcp-story-tonbo' as MachineId;
const LINUX = 'mcp-story-linux' as MachineId;
const nodeCapabilities = { mcpToolDiscovery: 1, mcpLocalAuthentication: 2, schedules: 4 };
/** `default_machine_protocol_capabilities()` in apps/cli-rs/crates/engine/src/data_plane.rs. */
const rustCapabilities = {
  machineIdentityRestore: 1,
  codeCollabAllChangesScope: 1,
  codeCollabDiffBlobs: 1,
  sessionLiveActivity: 1,
  machineDiskStatus: 1,
  managedDaemonUpdates: 1,
  sessionInputWithdraw: 1,
  verifiedSessionControl: 1,
  sessionInputAcceptance: 1,
  sessionInputDispatch: 1,
  sessionHistory: 5,
  sessionHistoryIncremental: 2,
  sessionHistorySubscription: 1,
  sessionCancelPolicy: 1,
  projectFolderSelection: 1,
  projectFileRoots: 1,
  localProjectBranchListing: 1,
  localProjectCreateDirectory: 1,
  localProjectRemoval: 1,
  localProjectFileSearch: 1,
  localProjectSkillsFingerprint: 1,
  localFileResources: 1,
  sessionDirectoryListing: 1,
  schedules: 3,
  managedCloudSchedules: 1,
  terminalNotifications: 1,
  sessionCollaborationControl: 1,
  acpCapabilityRefreshCache: 1,
  acpModelOptionsRead: 1,
  acpProtocolAuthentication: 2,
  acpAuthenticationInteractions: 2,
  acpAuthenticationMethodSelection: 1,
  machineAgentConfig: 1,
  sessionAgentSwitch: 1,
  sessionTitleRegeneration: 1,
};

type TonboShape = 'rust' | 'simulated';

function machinesFor(tonbo: TonboShape): MachineMeta[] {
  const node = (machine: Omit<MachineMeta, 'protocolCapabilities'>): MachineMeta => ({
    ...machine,
    protocolCapabilities: nodeCapabilities,
  });
  return [
    node({
      id: MAC,
      name: 'Mac',
      ownerUserId: viewerId,
      os: 'darwin',
      cliVersion: '0.113.1',
      sessions: [],
    }),
    tonbo === 'rust'
      ? {
          id: TONBO,
          name: 'Tonbo',
          ownerUserId: viewerId,
          os: 'linux',
          cliVersion: '0.1.0',
          sessions: [],
          protocolCapabilities: rustCapabilities,
        }
      : node({
          id: TONBO,
          name: 'Tonbo（模拟）',
          ownerUserId: viewerId,
          os: 'linux',
          cliVersion: '0.113.1',
          sessions: [],
        }),
    node({
      id: LINUX,
      name: 'Linux 构建机',
      ownerUserId: viewerId,
      os: 'linux',
      cliVersion: '0.113.1',
      sessions: [],
    }),
  ];
}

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

function readinessRows(machineId: MachineId, now: number, tonbo: TonboShape): Row[] {
  // A Rust daemon publishes no readiness rows at all.
  if (machineId === TONBO && tonbo === 'rust') return [];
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

function createRuntime(now: number, tonbo: TonboShape): WorkspaceRuntime {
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
    ...machinesFor(tonbo).map(
      (machine) =>
        [
          getMachineFlockDocId(workspaceId, machine.id),
          flockOf(readinessRows(machine.id, now, tonbo)),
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
  tonbo,
}: {
  settingsServerId?: McpServerId;
  settingsOpen: boolean;
  tonbo: TonboShape;
}) {
  const store = createStore();
  const now = getServerNow();
  const machines = machinesFor(tonbo);
  store.set(runtimeAtom, createRuntime(now, tonbo));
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
  tonbo,
  children,
}: {
  settingsServerId?: McpServerId;
  settingsOpen?: boolean;
  tonbo: TonboShape;
  children: ReactNode;
}) {
  const [store] = useState(() => createFixtureStore({ settingsServerId, settingsOpen, tonbo }));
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
      setRequest({
        machineName: selection.attention.machineName,
        remote: selection.attention.remote,
        issues,
      });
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

const scheduleAgent = {
  id: 'story-agent',
  name: 'DeepSeek',
  machineId: TONBO,
} as unknown as AgentConfigMeta;

/**
 * The schedule editor's run box for a schedule that runs on Tonbo, built from
 * the production pieces `schedules-workspace.tsx` composes: the "+" MCP menu
 * (`buildScheduleMcpMenu` with the target's availability), the machine pill,
 * and `collectScheduleSaveIssues`, whose marks appear beside the controls.
 */
function TonboSchedule() {
  const { t } = useTranslation();
  const tonbo = useAtomValue(getMachineMetaByIdAtomFamily(TONBO));
  const target = useMcpTargetAvailability(servers, TONBO);
  const [mcpServerIds, setMcpServerIds] = useState<McpServerId[] | undefined>([
    posthog.id,
    linear.id,
  ] as McpServerId[]);
  const mcpMenu = buildScheduleMcpMenu({
    value: mcpServerIds,
    onChange: setMcpServerIds,
    servers,
    defaultIds: [posthog.id, linear.id] as McpServerId[],
    catalogLoaded: true,
    catalogSynced: true,
    onManageMcp: () => undefined,
    ...(target ? { target } : {}),
    t,
  });
  const issues = collectScheduleSaveIssues(
    {
      workspaceReady: true,
      userId: viewerId,
      agent: { agentConfigId: scheduleAgent.id } as never,
      agentConfig: scheduleAgent,
      machine: tonbo as never,
      project: null,
      machineLocalProjectIds: new Set(),
      destination: { kind: 'new_session' },
      ...(mcpServerIds !== undefined ? { mcpServerIds } : {}),
    },
    t
  );
  const marks = (field: string) =>
    issues.filter((issue) => issue.field === field).map((issue) => issue.message);
  return (
    <div {...stylex.props(layout.page)}>
      <div {...stylex.props(layout.column)}>
        <ScheduleForm
          saving={false}
          onSave={() => undefined}
          timeZone="Asia/Shanghai"
          clockName={tonbo?.name ?? 'Tonbo'}
          issues={issues}
          agentBar={() => (
            <>
              <AttachmentAddMenu isMobile={false} isLanding menuSide="bottom" mcp={mcpMenu} />
              <FieldIssueMark messages={marks('mcp')} />
            </>
          )}
          contextBar={() => (
            <>
              <DesktopMachineMenu
                value={TONBO}
                options={[{ value: TONBO, label: tonbo?.name ?? 'Tonbo' }]}
                onChange={() => undefined}
              />
              <FieldIssueMark messages={marks('machine')} />
            </>
          )}
          initial={{
            title: '每日注册漏斗巡检',
            prompt: '每个工作日早上检查昨天的注册漏斗，有异常就总结原因。',
            trigger: { kind: 'cron', expression: '0 9 * * MON-FRI', timeZone: 'Asia/Shanghai' },
            misfire: 'run_once',
            overlap: 'queue_one',
          }}
        />
      </div>
    </div>
  );
}

const meta = {
  title: 'Settings/MCP machine readiness',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** Settings → MCP with the simulated Tonbo, which reports MCP state like the Node CLI. */
export const SettingsOverview: Story = {
  render: () => (
    <Fixture tonbo="simulated" settingsOpen>
      <DesktopSettingsModal />
    </Fixture>
  ),
};

/** PostHog's editor with the simulated Tonbo: a sign-in it reported missing, and its command. */
export const PostHogMachines: Story = {
  render: () => (
    <Fixture tonbo="simulated" settingsOpen settingsServerId={posthog.id as McpServerId}>
      <DesktopSettingsModal />
    </Fixture>
  ),
};

/** A simulated-Tonbo conversation's composer; open "+" → MCP to see the selection there. */
export const ComposerOnTonbo: Story = {
  render: () => (
    <Fixture tonbo="simulated">
      <TonboComposer />
    </Fixture>
  ),
};

/** Send with PostHog selected while the simulated Tonbo reported no PostHog sign-in. */
export const SendAttentionOnTonbo: Story = {
  render: () => (
    <Fixture tonbo="simulated">
      <TonboComposer attentionOnMount />
    </Fixture>
  ),
};

/** Settings → MCP with Tonbo as a Rust daemon registers today: it reports no MCP state. */
export const RustTonboSettingsOverview: Story = {
  render: () => (
    <Fixture tonbo="rust" settingsOpen>
      <DesktopSettingsModal />
    </Fixture>
  ),
};

/** PostHog's editor with the Rust Tonbo: no state, no sign-in command, and why. */
export const RustTonboPostHogMachines: Story = {
  render: () => (
    <Fixture tonbo="rust" settingsOpen settingsServerId={posthog.id as McpServerId}>
      <DesktopSettingsModal />
    </Fixture>
  ),
};

/** The composer on the Rust Tonbo: nothing is confirmed available, and nothing blocks a send. */
export const RustTonboComposer: Story = {
  render: () => (
    <Fixture tonbo="rust">
      <TonboComposer />
    </Fixture>
  ),
};

/** A schedule that runs on the Rust Tonbo, with PostHog and Linear chosen explicitly. */
export const RustTonboSchedule: Story = {
  render: () => (
    <Fixture tonbo="rust">
      <TonboSchedule />
    </Fixture>
  ),
};

/**
 * The real way into Settings from a conversation: open "+" → MCP → "Manage MCP
 * servers" in the composer, which calls `openSettings('mcp', { machineId })`
 * with the machine the conversation runs on, so the page opens on Tonbo.
 */
export const RustTonboFromSession: Story = {
  render: () => (
    <Fixture tonbo="rust">
      <TonboComposer />
      <DesktopSettingsModal />
    </Fixture>
  ),
};

/** The same jump with the simulated Tonbo, which reports a missing PostHog sign-in. */
export const SimulatedTonboFromSession: Story = {
  render: () => (
    <Fixture tonbo="simulated">
      <TonboComposer />
      <DesktopSettingsModal />
    </Fixture>
  ),
};
