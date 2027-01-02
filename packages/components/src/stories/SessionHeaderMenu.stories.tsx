import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Provider, createStore } from 'jotai';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import type { MachineId, SessionId, SessionMeta } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { PanelRight, SquareArrowOutUpRight } from 'lucide-react';

import {
  SessionHeaderMenu,
  type SessionOwnerMenuState,
} from '@/components/sessions/session-chat-interface';
import { SessionInfoDialog } from '@/components/sessions/session-info-dialog';
import { SessionSidePanelTabBar } from '@/components/sessions/session-side-panel-tab-bar';
const storyLayout = stylex.create({
  row: {
    display: 'flex',
    'min-height': '100dvh',
    'min-width': '32rem',
    'align-items': 'flex-start',
    'justify-content': 'center',
    'background-color': 'hsl(var(--background) / 1)',
    'padding-top': 'calc(var(--spacing) * 24)',
    color: 'hsl(var(--foreground) / 1)',
  },
  botPanelFrame: {
    width: '680px',
    maxWidth: '100%',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: '10px',
    backgroundColor: colors.background,
    overflow: 'hidden',
  },
  botPanelFrameNarrow: {
    width: '340px',
  },
  botPanelHeader: {
    height: '44px',
    borderBottomWidth: '0.5px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  botPanelActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
  },
  botPanelMenuHost: {
    display: 'inline-flex',
    alignItems: 'center',
  },
  botPanelBody: {
    padding: space[4],
    minHeight: '360px',
    color: colors.secondaryLabel,
    fontSize: '0.875rem',
  },
});

const ownerMenuState: SessionOwnerMenuState = {
  ownerUserId: 'user-story',
  members: [
    { userId: 'user-story', name: 'Rem', email: 'rem@loro.dev', image: null },
    { userId: 'user-teammate', name: 'Ada Lovelace', email: 'ada@loro.dev', image: null },
    { userId: 'user-third', name: 'Grace Hopper', email: 'grace@loro.dev', image: null },
  ],
  onChangeOwner: fn(),
};

const githubWorktreeSession = {
  id: 'session-header-menu-story',
  machineId: 'machine-header-menu-story',
  userId: 'user-story',
  cliType: 'builtin',
  agentType: 'codex',
  createdAt: '2026-07-13T00:00:00.000Z',
  project: {
    kind: 'github',
    repoFullName: 'zxch3n/test-readme',
    branch: 'main',
  },
  repoFullName: 'zxch3n/test-readme',
  baseBranch: 'main',
  branchName: 'docs/append-line-to-readmemd',
  isWorktree: true,
} as SessionMeta;

const meta = {
  title: 'Sessions/SessionHeaderMenu',
  component: SessionHeaderMenu,
  parameters: {
    layout: 'fullscreen',
  },
  decorators: [
    (Story) => (
      <div {...stylex.props(storyLayout.row)}>
        <Story />
      </div>
    ),
  ],
  args: {
    session: githubWorktreeSession,
    workspacePath: '/Users/developer/Code/test-readme',
    machineName: 'Rems-MacBook-Pro.local',
    onCopyConversationHistory: fn(),
    onCopyUrl: fn(),
    onCopyDeepLink: fn(),
    onShareWithTeam: fn(),
    sharing: {
      visibility: 'private',
      privateReason: 'machine',
      canManage: true,
      machineId: 'machine-header-menu-story' as MachineId,
      localProjectId: null,
      machineName: 'Rems-MacBook-Pro.local',
      projectName: null,
    },
    onOpenSearch: fn(),
    onFork: fn(),
    forkWorktreeAvailability: 'available',
    onRename: fn(),
    onSnooze: fn(),
    onSettle: fn(),
    onMoveToFocus: fn(),
    onArchive: fn(),
    t: (_key, fallback, options) =>
      Object.entries(options ?? {}).reduce(
        (message, [name, value]) => message.replaceAll(`{{${name}}}`, String(value)),
        fallback
      ),
  },
} satisfies Meta<typeof SessionHeaderMenu>;

export default meta;
type Story = StoryObj<typeof meta>;

export const GitHubWorktree: Story = {
  globals: { theme: 'dark' },
};

export const GitHubWorktreeAmbient: Story = {};

/**
 * Multi-member workspace: "Session info…" lists the owner with a Change
 * picker. Single-member workspaces pass no `owner` at all, so the owner row is
 * absent — that is the `GitHubWorktree` story above.
 */
export const MultiMemberOwnerTransfer: Story = {
  globals: { theme: 'dark' },
  args: { owner: ownerMenuState },
};

/** A transfer that is still writing: every picker row is inert and the target spins. */
export const OwnerTransferPending: Story = {
  globals: { theme: 'dark' },
  args: { owner: { ...ownerMenuState, pendingUserId: 'user-teammate' } },
};

export const SharingUnknown: Story = {
  args: {
    sharing: {
      visibility: 'unknown',
      canManage: false,
      machineId: 'machine-header-menu-story' as MachineId,
      localProjectId: null,
      machineName: 'Synthetic machine',
      projectName: null,
    },
  },
};

export const OpenedSessions: Story = {
  args: {
    openedByRelations: {
      opened: [
        {
          sessionId: 'synthetic-opened-review' as SessionId,
          title: 'Review the proposed changes',
          target: { sessionId: 'synthetic-opened-review' as SessionId },
        },
        {
          sessionId: 'synthetic-opened-followup' as SessionId,
          title: 'Follow up on the browser checks',
          target: { sessionId: 'synthetic-opened-followup' as SessionId },
        },
      ],
      onOpenSession: fn(),
    },
  },
};

export const OpenInIde: Story = {
  globals: { theme: 'dark' },
  args: {
    openInIde: {
      options: [
        { kind: 'builtin', id: 'vscode', label: 'VS Code' },
        { kind: 'builtin', id: 'cursor', label: 'Cursor' },
      ],
      selected: { kind: 'builtin', id: 'vscode', label: 'VS Code' },
      onOpen: fn(),
      onSelect: fn(),
    },
    openInFileManager: { label: 'Open in Finder', onOpen: fn() },
  },
};

export const EncryptedWorkspace: Story = {
  decorators: [
    (Story) => {
      const [store] = useState(() => {
        const value = createStore();
        value.set(workspaceContentModeAtom, {
          accountId: 'storybook',
          workspaceSlug: 'encrypted',
          workspaceId: 'encrypted',
          descriptor: { contentMode: 'e2ee', contentModeVersion: 1 },
        } as never);
        return value;
      });
      return (
        <Provider store={store}>
          <Story />
        </Provider>
      );
    },
  ],
};

/** The dialog behind "Session info…", open on its own. */
export const InfoDialog: Story = {
  globals: { theme: 'dark' },
  render: (args) => (
    <SessionInfoDialog
      open
      onOpenChange={fn()}
      repoFullName="zxch3n/test-readme"
      currentBranch="docs/append-line-to-readmemd"
      baseBranch="main"
      pullRequest={{
        url: 'https://github.com/zxch3n/test-readme/pull/42',
        number: 42,
        status: 'open',
        onOpen: fn(),
      }}
      machineName="Rems-MacBook-Pro.local"
      workspacePath="/Users/developer/Code/test-readme"
      sharing={args.sharing}
      owner={ownerMenuState}
      t={args.t}
    />
  ),
};

function BotPanelHeaderStory({
  args,
  narrow = false,
}: {
  args: React.ComponentProps<typeof SessionHeaderMenu>;
  narrow?: boolean;
}) {
  const [menuHost, setMenuHost] = useState<HTMLElement | null>(null);
  return (
    <div {...stylex.props(storyLayout.botPanelFrame, narrow && storyLayout.botPanelFrameNarrow)}>
      <SessionSidePanelTabBar
        scopeKey={narrow ? 'bot-panel-narrow' : 'bot-panel-wide'}
        tabs={[
          { id: 'bot-task-board', label: 'Tasks', kind: 'board', closeable: false, pinned: true },
          {
            id: 'bot-connectors',
            label: 'Connectors',
            kind: 'connectors',
            closeable: false,
            pinned: true,
          },
          { id: 'bot-memory', label: 'Memory', kind: 'memory', closeable: false, pinned: true },
          {
            id: 'session:bot-task-1',
            label: '更新 agy 绑定版本到最新',
            kind: 'session',
            closeable: true,
          },
        ]}
        activeTabId="session:bot-task-1"
        onTabSelect={fn()}
        onTabClose={fn()}
        closeTabLabel={(label) => `Close ${label}`}
        moreSlot={
          <div {...stylex.props(storyLayout.botPanelActions)}>
            <div ref={setMenuHost} {...stylex.props(storyLayout.botPanelMenuHost)} />
            <Button
              icon
              size="small"
              variant="ghost"
              title="Open as a full conversation"
              aria-label="Open as a full conversation"
              onClick={fn()}
            >
              <SquareArrowOutUpRight size={14} aria-hidden="true" />
            </Button>
          </div>
        }
        endSlot={
          narrow ? null : (
            <Button
              icon
              size="small"
              variant="ghost"
              title="Hide sidebar"
              aria-label="Hide sidebar"
              onClick={fn()}
            >
              <PanelRight size={15} aria-hidden="true" />
            </Button>
          )
        }
        xstyle={storyLayout.botPanelHeader}
      />
      <div {...stylex.props(storyLayout.botPanelBody)}>
        <p>Bot side-panel conversation view</p>
      </div>
      {menuHost ? createPortal(<SessionHeaderMenu {...args} />, menuHost) : null}
    </div>
  );
}

/** Bot side-panel conversation header (wide): More menu sits left of Open as a full conversation. */
export const BotSidePanelWide: Story = {
  args: {
    onShareAsImage: fn(),
    onOpenPublicShare: fn(),
    onForkAsText: fn(),
    openInIde: {
      options: [
        { kind: 'builtin', id: 'vscode', label: 'VS Code' },
        { kind: 'builtin', id: 'cursor', label: 'Cursor' },
      ],
      selected: { kind: 'builtin', id: 'vscode', label: 'VS Code' },
      onOpen: fn(),
      onSelect: fn(),
    },
    openInFileManager: { label: 'Open in Finder', onOpen: fn() },
  },
  render: (args) => <BotPanelHeaderStory args={args} />,
};

/** Bot side-panel conversation header (narrow overlay): keeps More menu left of Open as a full conversation. */
export const BotSidePanelNarrow: Story = {
  args: BotSidePanelWide.args,
  render: (args) => <BotPanelHeaderStory args={args} narrow />,
};
