import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import {
  useEffect,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { fn } from 'storybook/test';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import type { MachineId } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { E2eeFirstTaskList } from '@/components/e2ee/e2ee-first-task-list';
import { E2eeSetupList } from '@/components/e2ee/e2ee-setup-list';
import { E2eeSetupRow } from '@/components/e2ee/e2ee-setup-row';
import { ForceMobileLayoutProvider } from '@/hooks/use-mobile';

import type { FilterPill } from '@/components/mobile/mobile-filter-pill-bar';
import { StuckConnectionBanner } from '@/components/stuck-connection-banner';
import { buildDaemonInstallCommands } from '@/lib/daemon-installation';
import {
  MobileHomeScreen,
  type MobileConversationItem,
  type MobileHomeGitHubRepository,
  type MobileHomeLocalProject,
  type MobileHomeMachine,
  type MobileHomeTab,
  type MobileInboxItem,
  type MobileProjectsSubTab,
} from '@/components/mobile/mobile-home-screen';
const phoneFrame = stylex.create({
  frame: {
    height: { default: '100dvh', '@media (min-width: 40rem)': '852px' },
    width: { default: '100%', '@media (min-width: 40rem)': '393px' },
    borderRadius: { default: null, '@media (min-width: 40rem)': '34px' },
    backgroundColor: 'hsl(var(--background) / 1)',
    boxShadow: '0 0 #0000, 0 0 #0000, 0 0 #0000, 0 0 #0000, 0 25px 50px -12px rgb(0 0 0 / 0.25)',
    overflow: 'hidden',
  },
});

const storyViewport = stylex.create({
  canvas: {
    display: 'flex',
    minHeight: '100dvh',
    alignItems: 'center',
    justifyContent: 'center',
    '--story-device-canvas-components': '92.3% 0.003 48.717',
    backgroundColor: 'oklch(var(--story-device-canvas-components))',
    padding: { default: '0px', '@media (min-width: 40rem)': 'calc(var(--spacing) * 6)' },
  },
});

const meta = {
  title: 'Mobile/MobileHomeScreen',
  component: MobileHomeScreen,
  parameters: {
    layout: 'fullscreen',
  },
  tags: ['autodocs'],
} satisfies Meta<typeof MobileHomeScreen>;

export default meta;
type Story = StoryObj<typeof meta>;

const hour = 60 * 60 * 1000;
const now = Date.now();

const machines: MobileHomeMachine[] = [
  { id: 'zx-macbook', name: 'zx-macbook', isOnline: true },
  { id: 'lab-m2', name: 'lab-m2', isOnline: true },
  { id: 'mini-offline', name: 'mini-offline', isOnline: false },
];

const localProjects: MobileHomeLocalProject[] = [
  {
    id: 'zx-macbook:lody',
    machineId: 'zx-macbook',
    name: 'lody',
    path: '~/code/lody',
    conversationCount: 18,
    latestMessageAt: now - 0.5 * hour,
    unreadCount: 3,
  },
  {
    id: 'zx-macbook:loro',
    machineId: 'zx-macbook',
    name: 'loro',
    path: '~/code/loro',
    conversationCount: 2,
    latestMessageAt: now - 26 * hour,
  },
  {
    id: 'lab-m2:lody-mobile',
    machineId: 'lab-m2',
    name: 'lody-mobile',
    path: '~/work/lody-mobile',
    conversationCount: 7,
    latestMessageAt: now - 3 * hour,
    unreadCount: 1,
  },
];

const githubRepositories: MobileHomeGitHubRepository[] = [
  {
    id: 'loro-dev/lody',
    name: 'lody',
    fullName: 'loro-dev/lody',
    ownerHandle: 'loro-dev',
    ownerAvatarUrl: 'https://avatars.githubusercontent.com/loro-dev?size=80',
    description: 'AI-native local-first coding companion for terminals and editors',
    latestMessageAt: now - 1 * hour,
    unreadCount: 2,
  },
  {
    id: 'loro-dev/loro',
    name: 'loro',
    fullName: 'loro-dev/loro',
    ownerHandle: 'loro-dev',
    ownerAvatarUrl: 'https://avatars.githubusercontent.com/loro-dev?size=80',
    description: 'High-performance CRDT framework for local-first apps',
    latestMessageAt: now - 5 * hour,
  },
  {
    id: 'Leeeon233/mobile-shell-notes',
    name: 'mobile-shell-notes',
    fullName: 'Leeeon233/mobile-shell-notes',
    ownerHandle: 'Leeeon233',
    ownerAvatarUrl: 'https://avatars.githubusercontent.com/Leeeon233?size=80',
    latestMessageAt: now - 24 * hour,
  },
];

const chats: MobileConversationItem[] = [
  {
    id: 'session-1',
    title: '移动端主页 Konsta 重构',
    latestMessageAt: now - 0.2 * hour,
    ageLabel: '12m',
    branchName: 'feat/mobile-home',
    prNumber: 2061,
    prStatus: 'open',
    prUrl: 'https://github.com/loro-dev/lody/pull/2061',
    prCiState: 'f',
    addedLines: 234,
    deletedLines: 56,
    isWorking: true,
    machineId: 'zx-macbook',
  },
  {
    id: 'session-2',
    title: 'GitHub 授权仓库列表',
    latestMessageAt: now - 4 * hour,
    ageLabel: '4h',
    branchName: 'feat/github-list',
    addedLines: 47,
    deletedLines: 12,
    hasUnreadMessages: true,
    machineId: 'zx-macbook',
  },
  {
    id: 'session-3',
    title: 'Chat list accessibility',
    latestMessageAt: now - 18 * hour,
    ageLabel: '18h',
    machineId: 'zx-macbook',
  },
  {
    id: 'session-l1',
    title: 'iOS keyboard safe-area 验证',
    latestMessageAt: now - 50 * hour,
    ageLabel: '2d',
    branchName: 'fix/keyboard-safe-area',
    machineId: 'lab-m2',
  },
];

const inboxItems: MobileInboxItem[] = [
  {
    id: 'sharing-review',
    kind: 'sharing_review',
    title: 'Review what your team can see',
    description: '2 private machine or project resources are only visible to you.',
    updatedAt: now,
    unread: true,
    actionLabel: 'Review projects',
  },
  {
    id: 'permission-request',
    kind: 'permission_requested',
    title: '移动端主页 Konsta 重构',
    description: 'Approval needed: Run tests',
    updatedAt: now - hour,
    unread: true,
    actionLabel: 'Open conversation',
  },
  {
    id: 'session-complete',
    kind: 'session_completed',
    title: 'GitHub 授权仓库列表',
    description: 'Session completed.',
    updatedAt: now - 4 * hour,
    actionLabel: 'Open conversation',
  },
];

/* Filter pills + archive toggle so CrowdedHeaderStatus / filter-after-search
   can render the densest chrome (filter is after search; header trailing is
   archive + settings). */
const chatFilterPills: FilterPill[] = [
  {
    kind: 'single',
    id: 'status',
    fallbackLabel: '状态',
    options: [
      { id: 'all', label: '全部' },
      { id: 'running', label: '运行中' },
    ],
    selectedId: 'all',
    onSelect: fn(),
  },
];

function MobileHomeScreenStory({
  theme,
  connectionUiState = 'online',
  workspaceName = 'Lody',
  connectionBannerLabels,
  crowdedHeader = false,
  machines: machinesProp = machines,
  chats: chatsProp = chats,
  localProjects: localProjectsProp = localProjects,
  githubRepositories: githubRepositoriesProp = githubRepositories,
  initialTab = 'chat',
  showInboxTab = false,
  inboxItems: inboxItemsProp = [],
  workspaceSwitcher = false,
  projectActions = false,
  notices,
  firstTask,
  encrypted = false,
}: {
  theme: 'ios' | 'material';
  connectionUiState?: 'online' | 'loading' | 'offline' | 'reconnecting';
  workspaceName?: string;
  /** Override the status-pill copy — longer labels stress the header's
     true-center overlay against the trailing glass discs. */
  connectionBannerLabels?: {
    loading?: string;
    reconnecting?: string;
    offline?: string;
    recovered?: string;
  };
  /** Mount archive toggle + filter-after-search + settings. */
  crowdedHeader?: boolean;
  machines?: MobileHomeMachine[];
  chats?: MobileConversationItem[];
  localProjects?: MobileHomeLocalProject[];
  githubRepositories?: MobileHomeGitHubRepository[];
  initialTab?: MobileHomeTab;
  showInboxTab?: boolean;
  inboxItems?: MobileInboxItem[];
  workspaceSwitcher?: boolean;
  projectActions?: boolean;
  notices?: ReactNode;
  firstTask?: ReactNode;
  /** The first-run guide of an encrypted workspace. */
  encrypted?: boolean;
}) {
  const { t } = useTranslation();
  const [projectAction, setProjectAction] = useState('none');
  const [selectedTab, setSelectedTab] = useState<MobileHomeTab>(initialTab);
  const [selectedProjectsSubTab, setSelectedProjectsSubTab] =
    useState<MobileProjectsSubTab>('local');

  return (
    <div {...stylex.props(storyViewport.canvas)}>
      <div {...stylex.props(phoneFrame.frame)}>
        <MobileHomeScreen
          onTodayOpen={crowdedHeader ? fn() : undefined}
          theme={theme}
          workspace={{ id: 'lody', name: workspaceName }}
          workspaceOptions={[
            { id: 'lody', name: workspaceName, isActive: true },
            { id: 'loro-dev', name: 'loro-dev' },
            { id: 'personal', name: 'Personal' },
          ]}
          notices={notices}
          firstTask={firstTask}
          machines={machinesProp}
          showInboxTab={showInboxTab}
          inboxItems={inboxItemsProp}
          onInboxItemSelect={fn()}
          onInboxItemDismiss={fn()}
          connectionUiState={connectionUiState}
          selectedTab={selectedTab}
          selectedProjectsSubTab={selectedProjectsSubTab}
          onProjectsSubTabSelect={setSelectedProjectsSubTab}
          localProjects={localProjectsProp}
          githubRepositories={githubRepositoriesProp}
          chats={chatsProp}
          chatFilterPills={crowdedHeader ? chatFilterPills : undefined}
          onShowArchivedToggle={crowdedHeader ? fn() : undefined}
          labels={{
            switchWorkspace: '切换 workspace',
            connectionBanner: {
              loading: '连接中…',
              reconnecting: '正在重连…',
              offline: '离线',
              recovered: '已连接',
              ...connectionBannerLabels,
            },
            inboxTab: 'Inbox',
            inboxPlaceholder: '没有新通知',
            privateLabel: '私密',
            privateHelpAriaLabel: '了解私密资源',
            privateHelpTitle: '私密资源仅你可见',
            privateHelpDescription:
              '私密机器、本地项目及其中的对话不会向队友显示。你可以在设备设置中共享机器，或在项目设置中共享项目。',
            privateHelpClose: '知道了',
            projectsTab: '项目',
            localTab: '本地',
            githubTab: 'GitHub',
            chatTab: 'Chat',
            schedulesTab: '定时任务',
            newSchedule: '新建定时任务',
            settingsTab: '设置',
            newChatAriaLabel: '新建对话',
            recentProjectsHeading: '最近常用',
            allLocalProjectsHeading: '全部项目',
            allGitHubReposHeading: '全部仓库',
            emptyLocalProjects: '当前 workspace 没有已加入的本地项目',
            emptyGitHubProjects: '当前 workspace 没有已授权的 GitHub 仓库',
            emptyChats: '当前 workspace 还没有对话',
            emptySearch: '没有匹配的结果',
            onboarding: {
              title: 'Connect a machine to start',
              description: 'Agents run on a computer you own — this app is mission control.',
              commandHeading: 'One command — macOS / Linux',
              command: buildDaemonInstallCommands().command,
              commandHint:
                'Run the installer on a macOS/Linux server, VM, or computer. Node.js is included. It prints a sign-in link you can open on this phone.',
              copyCommandLabel: 'Copy command',
              shareCommandLabel: 'Send to computer',
              desktopHeading: 'Or on your computer',
              desktopHint:
                'Install the desktop app and sign in — it starts the agent runtime automatically.',
              shareDownloadLabel: 'Send to computer',
              copyDownloadLabel: 'Copy download link',
              nextStepsHeading: 'Once a machine is online',
              nextStepMachine: 'It shows up in this workspace automatically.',
              nextStepProject: 'Add a project folder on it from Projects → +.',
              nextStepAgent: 'Pick an agent in Settings → Agents, then send your first task.',
              ...(encrypted && {
                title: t('e2ee.firstMachine.title'),
                description: t('e2ee.firstMachine.description', { workspace: workspaceName }),
                commandHeading: t('e2ee.firstMachine.server'),
                commandHint: t('e2ee.firstMachine.serverHelp'),
                encryptedActionLabel: t('e2ee.firstMachine.createCommand'),
                nextStepsHeading: t('e2ee.firstMachine.next'),
                encryptedNextSteps: t('e2ee.firstMachine.appears'),
              }),
            },
          }}
          onWorkspaceSelect={fn()}
          onWorkspaceMenuOpen={workspaceSwitcher ? fn() : undefined}
          onTabSelect={setSelectedTab}
          onAddLocalProject={projectActions ? () => setProjectAction('local') : undefined}
          onAddGitHubRepository={projectActions ? () => setProjectAction('github') : undefined}
          onLocalProjectSelect={fn()}
          onGitHubRepositorySelect={fn()}
          onChatSelect={fn()}
          onSettingsOpen={fn()}
          onNewChat={fn()}
          onboardingDownloadUrl="https://lody.ai/download"
          onOnboardingConnectMachine={encrypted ? fn() : undefined}
        />
        {projectActions ? <output data-project-action={projectAction} hidden /> : null}
      </div>
    </div>
  );
}

/* Schedules tab mounts the real workspace, which asks the platform for
   machine rows. The local platform has no cloud capabilities, so those
   queries skip instead of throwing. */
const schedulesStoryPlatform = createLocalPlatformProvider({
  session: createStaticStore({ status: 'authenticated', user: { id: 'owner', name: 'Lody' } }),
  workspaces: createStaticStore({
    status: 'ready',
    workspaces: [{ id: 'lody', name: 'Lody', slug: null, role: 'owner' }],
    activeWorkspaceId: 'lody',
  }),
});

/** Phone schedules tab: home header and bottom dock, not the standalone list. */
export const SchedulesTab: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines,
    selectedTab: 'schedules',
    localProjects,
    githubRepositories,
    chats,
  },
  render: () => (
    <ForceMobileLayoutProvider force>
      <PlatformContext.Provider value={schedulesStoryPlatform}>
        <MobileHomeScreenStory theme="ios" initialTab="schedules" workspaceSwitcher />
      </PlatformContext.Provider>
    </ForceMobileLayoutProvider>
  ),
};

export const IOS: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines,
    selectedTab: 'chat',
    localProjects,
    githubRepositories,
    chats,
  },
  render: () => <MobileHomeScreenStory theme="ios" />,
};

export const OwnedHeaderControls: Story = {
  args: IOS.args,
  render: () => (
    <div
      data-owned-home-controls=""
      className="dark-scope"
      style={{ '--color-white': '#93c5fd' } as CSSProperties}
    >
      <MobileHomeScreenStory
        theme="ios"
        crowdedHeader
        workspaceSwitcher
        chats={chats.slice(1, 3)}
        githubRepositories={[]}
      />
    </div>
  ),
};

/** A synthetic, non-square logo makes both the cover fit and circular crop visible. */
export const WorkspaceLogo: Story = {
  args: {
    ...IOS.args,
    theme: 'ios',
    workspace: {
      id: 'lody',
      name: 'Lody',
      avatarUrl: `data:image/svg+xml,${encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect width="160" height="100" fill="#f7c56c"/><path d="M0 0h40v100H0zM120 0h40v100h-40z" fill="#df7356"/><circle cx="80" cy="50" r="24" fill="#315e73"/></svg>'
      )}`,
    },
    onWorkspaceMenuOpen: fn(),
  },
  render: (args) => (
    <div style={{ width: 393, height: 852 }}>
      <MobileHomeScreen {...args} />
    </div>
  ),
};

export const WorkspaceLogoWithoutSwitcher: Story = {
  ...WorkspaceLogo,
  args: { ...WorkspaceLogo.args, onWorkspaceMenuOpen: undefined },
};

export const Material: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines,
    selectedTab: 'chat',
    localProjects,
    githubRepositories,
    chats,
  },
  render: () => <MobileHomeScreenStory theme="material" />,
};

export const TeamInboxAndPrivateResources: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines,
    selectedTab: 'inbox',
    localProjects,
    githubRepositories,
    chats,
  },
  render: () => (
    <MobileHomeScreenStory
      theme="ios"
      initialTab="inbox"
      showInboxTab
      inboxItems={inboxItems}
      machines={machines.map((machine, index) => ({
        ...machine,
        isPrivate: index === 0,
      }))}
      localProjects={localProjects.map((project, index) => ({
        ...project,
        isPrivate: index === 0,
      }))}
    />
  ),
};

export const TeamPrivateProjects: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines,
    selectedTab: 'projects',
    localProjects,
    githubRepositories,
    chats,
  },
  render: () => (
    <MobileHomeScreenStory
      theme="ios"
      initialTab="projects"
      showInboxTab
      machines={machines.map((machine, index) => ({
        ...machine,
        isPrivate: index === 0,
      }))}
      localProjects={localProjects.map((project, index) => ({
        ...project,
        isPrivate: index < 2,
      }))}
    />
  ),
};

/** Real Add/Help sheet entrances; existing stories keep their omitted action callbacks. */
export const SafeAreaSheets: Story = {
  ...TeamPrivateProjects,
  render: () => (
    <MobileHomeScreenStory
      theme="ios"
      initialTab="projects"
      showInboxTab
      projectActions
      machines={machines.map((machine, index) => ({ ...machine, isPrivate: index === 0 }))}
      localProjects={localProjects.map((project, index) => ({ ...project, isPrivate: index < 2 }))}
    />
  ),
};

export const TeamPrivateConversationGroups: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines,
    selectedTab: 'chat',
    localProjects,
    githubRepositories,
    chats,
  },
  render: () => (
    <MobileHomeScreenStory
      theme="ios"
      chats={chats.map((chat, index) => ({
        ...chat,
        kind: 'local',
        projectKey: index < 3 ? 'zx-macbook:lody' : 'lab-m2:lody-mobile',
        projectLabel: index < 3 ? 'lody' : 'lody-mobile',
        isPrivateProject: index < 3,
      }))}
    />
  ),
};

export const TeamTaskOwners: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines,
    selectedTab: 'chat',
    localProjects,
    githubRepositories,
    chats,
  },
  render: () => (
    <MobileHomeScreenStory
      theme="ios"
      chats={chats.map((chat, index) => ({
        ...chat,
        owner: {
          id: `team-member-${index}`,
          name: ['Ada Lovelace', 'Grace Hopper', 'Margaret Hamilton'][index % 3],
        },
      }))}
    />
  ),
};

/* The stuck-connection recovery hint layered over the home screen, exactly as
   `MainLayout` mounts it after 45s of continuous `loading`. The banner is
   fixed-positioned to the viewport, so view this story at a phone-sized
   viewport for a faithful composition. */
export const StuckConnectionHint: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines,
    selectedTab: 'chat',
    localProjects,
    githubRepositories,
    chats,
  },
  render: () => (
    <>
      <MobileHomeScreenStory theme="ios" connectionUiState="loading" />
      <StuckConnectionBanner
        labels={{
          title: '连接时间较长',
          description: '可能是登录、网络或本地数据异常',
          recover: '恢复选项',
          dismissAriaLabel: '关闭',
        }}
        onRecover={fn()}
        onDismiss={fn()}
      />
    </>
  ),
};

export const Reconnecting: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines,
    selectedTab: 'chat',
    localProjects,
    githubRepositories,
    chats,
  },
  render: () => <MobileHomeScreenStory theme="ios" connectionUiState="reconnecting" />,
};

export const Offline: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines,
    selectedTab: 'chat',
    localProjects,
    githubRepositories,
    chats,
  },
  render: () => <MobileHomeScreenStory theme="ios" connectionUiState="offline" />,
};

/* Regression guard for the densest home chrome: Today + Settings in the
   header, filter/archive toggle on the first group heading, and a wide
   reconnecting label bounded inside the middle slot between leading and
   trailing controls so it cannot overlap them. */
export const CrowdedHeaderStatus: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines,
    selectedTab: 'chat',
    localProjects,
    githubRepositories,
    chats,
  },
  render: () => (
    <MobileHomeScreenStory
      theme="ios"
      crowdedHeader
      connectionUiState="reconnecting"
      connectionBannerLabels={{ reconnecting: 'Reconnecting…' }}
    />
  ),
};

/* A long workspace name no longer reaches the header (the switcher is
   icon-only), but it still flows into the switcher sheet and aria label —
   keep the case rendered. */
export const LongWorkspaceName: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines,
    selectedTab: 'chat',
    localProjects,
    githubRepositories,
    chats,
  },
  render: () => (
    <MobileHomeScreenStory
      theme="ios"
      connectionUiState="reconnecting"
      workspaceName="loro-dev-internal-tools"
    />
  ),
};

/* End-to-end recovery flow, scripted for visual QA:
   reconnecting (1.2s) → online → header status shows the green ✓ for
   1.2s → fades back to empty. Lets the cross-fade between states play
   out in the header's inline status slot in a single story. */
function ReconnectingRecoveryDemo({ theme }: { theme: 'ios' | 'material' }) {
  const [state, setState] = useState<'reconnecting' | 'online'>('reconnecting');
  useEffect(() => {
    const id = window.setTimeout(() => setState('online'), 1800);
    return () => window.clearTimeout(id);
  }, []);
  return <MobileHomeScreenStory theme={theme} connectionUiState={state} />;
}

export const ReconnectingRecovery: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines,
    selectedTab: 'chat',
    localProjects,
    githubRepositories,
    chats,
  },
  render: () => <ReconnectingRecoveryDemo theme="ios" />,
};

/* First-run state: the user installed the mobile app before ever starting
   the desktop client, so the workspace has no machines and no
   conversations. The Chat tab then guides them to download + launch Lody
   on their computer instead of showing a bare "no conversations" line. */
export const FirstRunOnboarding: Story = {
  args: {
    workspace: { id: 'lody', name: 'Lody' },
    machines: [],
    selectedTab: 'chat',
    localProjects: [],
    githubRepositories: [],
    chats: [],
  },
  render: () => (
    <MobileHomeScreenStory
      theme="ios"
      machines={[]}
      chats={[]}
      localProjects={[]}
      githubRepositories={[]}
    />
  ),
};

/** A setup card with synthetic content, spaced as `E2eeHomeNotices` spaces it. */
const setupCard = (
  <div style={{ marginBottom: 12 }}>
    <E2eeSetupList testId="story-setup" title="Acme setup" onHide={fn()}>
      <E2eeSetupRow title="Workspace recovery" text="Saved and tested" done />
      <E2eeSetupRow
        title="Computer access"
        action={
          <Button size="small" variant="secondary">
            Add a computer
          </Button>
        }
      />
    </E2eeSetupList>
  </div>
);

/** What waits for the person leads the list. */
export const WithNotices: Story = {
  args: IOS.args,
  render: () => <MobileHomeScreenStory theme="ios" notices={setupCard} />,
};

/** The same above the first-run guide of an encrypted workspace, as right after creating it on
 * a phone. */
export const FirstRunWithNotices: Story = {
  args: FirstRunOnboarding.args,
  render: () => (
    <MobileHomeScreenStory
      theme="ios"
      machines={[]}
      chats={[]}
      localProjects={[]}
      githubRepositories={[]}
      workspaceName="Acme"
      notices={setupCard}
      encrypted
    />
  ),
};

const linDesktop = { id: 'lin-desktop' as MachineId, name: 'lin-desktop', isOnline: true };
/** An encrypted workspace from its first machine to its first chat. */
const firstTaskStory = (props: Partial<ComponentProps<typeof E2eeFirstTaskList>>): Story => ({
  args: FirstRunOnboarding.args,
  render: () => (
    <MobileHomeScreenStory
      theme="ios"
      machines={[linDesktop]}
      chats={[]}
      localProjects={[]}
      githubRepositories={[]}
      workspaceName="Acme"
      notices={setupCard}
      firstTask={
        <E2eeFirstTaskList
          machines={[linDesktop]}
          presenceSynced
          agents={[]}
          hasProject={false}
          onChooseAgent={fn()}
          onAddProject={fn()}
          onNewChat={fn()}
          {...props}
        />
      }
    />
  ),
});
export const FirstTask: Story = firstTaskStory({});
export const FirstTaskAgentChosen: Story = firstTaskStory({
  agents: [{ machineId: linDesktop.id }],
});
export const FirstTaskReady: Story = firstTaskStory({
  agents: [{ machineId: linDesktop.id }],
  hasProject: true,
});
export const FirstTaskSeveralMachines: Story = firstTaskStory({
  machines: [linDesktop, { ...linDesktop, id: 'macbook-air' as MachineId, name: 'MacBook Air' }],
});
export const FirstTaskMachineOffline: Story = firstTaskStory({
  machines: [{ ...linDesktop, isOnline: false }],
});
/** Right after opening the app: nobody knows yet whether the machine is online. */
export const FirstTaskConnecting: Story = firstTaskStory({
  machines: [{ ...linDesktop, isOnline: false }],
  presenceSynced: false,
});
