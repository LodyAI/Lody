import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { Provider, createStore } from 'jotai';
import { useState } from 'react';
import { fn, userEvent, within } from 'storybook/test';
import {
  getLodySessionPresenceKey,
  getServerNow,
  type LodyPresenceInstanceId,
  type MachineId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { lodyPresenceStatesAtom } from '@/atoms/presence';
import { SessionInfoBar } from '@/components/sessions/session-info-bar';
import { SubConversationList } from '@/components/sessions/sub-conversations-panel';
import { SessionRelationsChip } from '@/components/sessions/session-relations-chip';
import { buildSessionRelationTree } from '@/lib/session-relation-tree';
const storyLayoutStyles = stylex.create({
  frame: {
    height: 'calc(var(--spacing) * 14)',
    borderRadius: 'var(--radius-lg)',
    borderStyle: 'solid',
    borderWidth: '1px',
    borderColor: 'color-mix(in oklab, hsl(var(--border) / 1) 60%, transparent)',
    backgroundColor: 'color-mix(in oklab, hsl(var(--muted) / 1) 30%, transparent)',
    paddingInline: 'calc(var(--spacing) * 3)',
    paddingBlock: 'calc(var(--spacing) * 2)',
    fontSize: 'var(--text-xs)',
    lineHeight: 'var(--text-xs--line-height)',
    color: 'hsl(var(--muted-foreground) / 1)',
  },
});

const storyLayout = stylex.create({
  stack: {
    display: 'flex',
    'max-width': '100%',
    'flex-direction': 'column',
  },
  frame: {
    height: 'calc(var(--spacing) * 60)',
  },
});

const machineId = 'machine-1' as MachineId;
const NOW = Date.parse('2026-09-25T08:00:00.000Z');
let clock = 0;
const session = (
  id: string,
  title: string,
  agentType: string,
  extra: Partial<SessionMeta> = {}
): SessionMeta => ({
  id: id as SessionId,
  machineId,
  createdAt: new Date(NOW + clock++ * 1000).toISOString(),
  userId: 'user-1',
  cliType: 'builtin',
  agentType,
  title,
  ...extra,
});

// Plan ─ Review            (a Session)
//      └ Relations[3 Tabs] (a Session with Tabs, opened from Plan)
//          └ Mobile audit  (opened from one of those Tabs)
const SESSIONS: SessionMeta[] = [
  session('plan', 'Plan the relations rollout', 'claude'),
  session('review', 'Review local project branch state fix', 'codex', {
    openedBySessionId: 'plan' as SessionId,
    lastMessageAt: NOW,
    lastReadAt: NOW - 60_000,
  }),
  session('relations', 'Build the relations tree', 'claude', {
    openedBySessionId: 'plan' as SessionId,
  }),
  session('relations-tests', 'Write tree unit tests', 'claude', {
    parentSessionId: 'relations' as SessionId,
  }),
  session('relations-story', 'Storybook fixtures', 'codex', {
    parentSessionId: 'relations' as SessionId,
  }),
  session('mobile', 'Audit MCP cards on mobile', 'claude', {
    openedBySessionId: 'relations-story' as SessionId,
    openedByRootSessionId: 'relations' as SessionId,
  }),
];

const PRESENCE: Record<string, 'running' | 'requestPermission'> = {
  'relations-tests': 'running',
  mobile: 'requestPermission',
};

function buildPresenceStates() {
  return Object.fromEntries(
    Object.entries(PRESENCE).map(([sessionId, type]) => {
      const instanceId = `storybook-${sessionId}` as LodyPresenceInstanceId;
      return [
        getLodySessionPresenceKey(sessionId as SessionId, instanceId),
        {
          kind: 'session' as const,
          sessionId: sessionId as SessionId,
          machineId,
          instanceId,
          status: { type },
          updatedAt: getServerNow(),
        },
      ];
    })
  );
}

function StoryHarness({
  currentSessionId,
  defaultOpen,
  initialStopped = false,
  width = 720,
}: {
  currentSessionId: string;
  defaultOpen?: boolean;
  initialStopped?: boolean;
  width?: number;
}) {
  const [store] = useState(() => {
    const next = createStore();
    next.set(lodyPresenceStatesAtom, buildPresenceStates());
    return next;
  });
  const [stopped, setStopped] = useState(initialStopped);
  const tree = buildSessionRelationTree(SESSIONS, currentSessionId as SessionId)!;
  tree.session = { ...tree.session, collaborationStopped: stopped };
  return (
    <Provider store={store}>
      <div {...stylex.props(storyLayout.stack)} style={{ width }}>
        {/* Room above the bar so the popover (side=top) stays visible. */}
        <div {...stylex.props(storyLayout.frame)} />
        <SessionInfoBar
          status={null}
          projectName="LodyAI/Lody"
          branch="session/1bc529fc"
          diffStat={{ add: 525, del: 102 }}
          onOpenAllChanges={fn()}
          relations={
            <SessionRelationsChip
              tree={tree}
              currentSessionId={currentSessionId as SessionId}
              onOpenSession={fn()}
              defaultOpen={defaultOpen}
              onSetCollaborationStopped={async (next) => setStopped(next)}
            />
          }
        />
        <div {...stylex.props(storyLayoutStyles.frame)}>(composer placeholder)</div>
      </div>
    </Provider>
  );
}

const meta = {
  title: 'Sessions/SessionRelationsChip',
  component: StoryHarness,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
} satisfies Meta<typeof StoryHarness>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Closed: Story = { args: { currentSessionId: 'relations' } };

export const OpenFromMiddle: Story = {
  args: { currentSessionId: 'relations', defaultOpen: true },
};

export const OpenFromTab: Story = {
  args: { currentSessionId: 'relations-story', defaultOpen: true },
};

export const OpenFromLeaf: Story = {
  args: { currentSessionId: 'mobile', defaultOpen: true },
};

export const ConfirmStop: Story = {
  args: { currentSessionId: 'relations', defaultOpen: true },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(
      await page.findByRole('button', {
        name: /Stop all conversation collaboration|终止全部对话协作/,
      })
    );
  },
};

export const CollaborationStopped: Story = {
  args: { currentSessionId: 'relations', defaultOpen: true, initialStopped: true },
};

export const NarrowTabRow: Story = {
  args: { currentSessionId: 'relations-story', defaultOpen: true, width: 360 },
};

export const SubConversations: Story = {
  args: { currentSessionId: 'plan' },
  render: ({ currentSessionId }) => {
    const store = createStore();
    store.set(lodyPresenceStatesAtom, buildPresenceStates());
    const openedBySessionId = currentSessionId as SessionId;
    return (
      <Provider store={store}>
        <div style={{ width: 320, height: 480 }}>
          <SubConversationList
            sessionId={openedBySessionId}
            sessions={[
              ...SESSIONS,
              session('design', 'Compare navigation options', 'codex', { openedBySessionId }),
              session('copy', 'Check translations', 'claude', {
                openedBySessionId,
                lastMessageAt: NOW,
                lastReadAt: NOW,
                settledAt: NOW,
              }),
            ]}
            onOpenSession={fn()}
          />
        </div>
      </Provider>
    );
  },
};
