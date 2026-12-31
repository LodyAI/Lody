import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import type { CSSProperties } from 'react';
import {
  LOCAL_WORKTREE_BASE_WARNING_SOURCES,
  type SessionHistoryParsed,
  type SessionId,
} from '@lody/shared';

import { MessageRowView } from '@/components/ai-gui/view';
import { ConversationColumn } from '@/components/shared/conversation-column';
const storyLayout = stylex.create({
  frame: {
    width: '720px',
    'max-width': '100vw',
    'background-color': 'hsl(var(--background) / 1)',
    'padding-block': 'calc(var(--spacing) * 4)',
  },
});

/**
 * The `agent_warning` system notice, rendered through the real `MessageRowView`
 * system-message path inside the shared conversation column.
 *
 * It sits among prose and tool rows, so it takes the conversation's soft-well
 * material rather than an outlined alert: a low tone tint, the status colour on
 * the glyph and label, and the body at the well's leading edge. The long and
 * multi-line cases are here because an agent warning is arbitrary runtime text —
 * it wraps rather than clipping, and it must not stretch the column.
 *
 * Local worktree base notices are the provenance exception: the conversation
 * opens with them as a dashed line above its first turn, so they read as where
 * the Session started rather than as a result of the turn.
 */
const meta = {
  title: 'Sessions/AgentWarningNotice',
  component: MessageRowView,
  parameters: { layout: 'fullscreen' },
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <div {...stylex.props(storyLayout.frame)}>
        <ConversationColumn>
          <Story />
        </ConversationColumn>
      </div>
    ),
  ],
} satisfies Meta<typeof MessageRowView>;

export default meta;
type Story = StoryObj<typeof meta>;

const sessionId = 'agent-warning-session' as SessionId;

const warningMessage = (
  message: string,
  source = 'acp',
  branch?: string
): SessionHistoryParsed => ({
  id: `agent-warning-${message.length}`,
  role: 'system',
  timestamp: '2026-09-20T22:41:00.000Z',
  read: true,
  items: [
    {
      type: 'system_notice',
      name: 'agent_warning',
      meta: { message, source, ...(branch ? { branch } : {}) },
    },
  ],
});

/** The ordinary case: one short line beside the triangle. */
export const Short: Story = {
  args: {
    message: warningMessage('Context is nearly full; older turns may be dropped.'),
    sessionId,
  },
};

export const StopRequestFailed: Story = {
  args: {
    message: warningMessage('The agent connection rejected cancellation.', 'sessionCancelFailed'),
    sessionId,
  },
};

export const StopTerminationFailed: Story = {
  args: {
    message: warningMessage(
      'Process termination failed: the process is still alive.',
      'sessionTerminationFailed'
    ),
    sessionId,
  },
};

export const StopTimedOut: Story = {
  args: {
    message: warningMessage('ACP prompt cancellation timed out', 'sessionStopTimedOut'),
    sessionId,
  },
};

/** About the machine, not this conversation: one closed line, told once. */
export const MachineCondition: Story = {
  args: {
    message: warningMessage(
      'OS sandboxing is unavailable; sessions will run without sandboxing (bubblewrap (bwrap) not found)',
      'sandboxUnavailable'
    ),
    sessionId,
  },
};

/** Wraps inside the column instead of widening it. */
export const LongSingleLine: Story = {
  args: {
    message: warningMessage(
      'The configured model is unavailable for this account, so the request fell back to the default model. Billing and rate limits follow the fallback, not the model you selected.'
    ),
    sessionId,
  },
};

/** Agent text arrives with its own newlines; `whitespace-pre-wrap` keeps them. */
export const MultiLine: Story = {
  args: {
    message: warningMessage(
      'Two problems were found:\n  1. `pnpm-lock.yaml` is out of date\n  2. the managed runtime checksum does not match\n\nThe turn continued with the cached runtime.'
    ),
    sessionId,
  },
};

export const ScopedPalette: StoryObj = {
  render: () => (
    <div
      data-warning-palette=""
      style={
        {
          '--color-amber-600': 'rgb(111 47 189)',
          '--color-amber-400': 'rgb(20 142 107)',
        } as CSSProperties
      }
    >
      <div className="dark-scope" data-warning-scope="dark">
        <MessageRowView message={warningMessage('Scoped warning text.')} sessionId={sessionId} />
      </div>
      <div className="dark-scope">
        <div className="light-scope" data-warning-scope="light">
          <MessageRowView message={warningMessage('Scoped warning text.')} sessionId={sessionId} />
        </div>
      </div>
    </div>
  ),
};

export const Neutral: Story = {
  args: {
    sessionId,
    message: {
      ...warningMessage('Provider is currently at capacity.'),
      items: [
        {
          type: 'system_notice',
          name: 'chat_failed',
          meta: {
            reason: 'acp_provider_overloaded',
            message: 'Provider is currently at capacity.',
          },
        },
      ],
    },
  },
};

/** The agent process ended while it still reported background work after its Turn. */
export const NativeWorkInterrupted: Story = {
  args: {
    message: warningMessage(
      'The agent process ended while it still reported background work.',
      'nativeWorkInterrupted'
    ),
    sessionId,
  },
};

/** Delegated results past the chain cap wait for the human's next message. */
export const DelegationChainResultsHeld: Story = {
  args: {
    message: warningMessage(
      'The delegation chain reached its limit of 16 hops, so 2 delegated results were not handed to the agent automatically. They will be included with your next message.',
      'delegationChainResultsHeld'
    ),
    sessionId,
  },
};

/** A Turn at the chain cap tried to create a Session or send a chat. */
export const DelegationChainDispatchRejected: Story = {
  args: {
    message: warningMessage(
      'This turn reached the delegation chain limit of 16 hops, so the agent could not create Sessions or send chats from it. A new message from you starts a fresh chain.',
      'delegationChainDispatchRejected'
    ),
    sessionId,
  },
};

/** Worktree provenance opens the conversation as a quiet rule, not a warning box. */
export const LocalWorktreeBaseFromRemote: Story = {
  args: {
    message: warningMessage(
      'Local release is 3 commits behind origin/release. The worktree starts from origin/release.',
      LOCAL_WORKTREE_BASE_WARNING_SOURCES.remoteAhead,
      'refs/remotes/origin/release'
    ),
    sessionId,
  },
};

/** The local branch has unpushed commits, so the worktree starts from it. */
export const LocalWorktreeBaseLocalAhead: Story = {
  args: {
    message: warningMessage(
      'Local release is 2 commits ahead of origin/release. The worktree starts from local release.',
      LOCAL_WORKTREE_BASE_WARNING_SOURCES.localAhead,
      'refs/heads/release'
    ),
    sessionId,
  },
};

/** Local and remote both moved; the worktree keeps the local branch. */
export const LocalWorktreeBaseDiverged: Story = {
  args: {
    message: warningMessage(
      'Local release has 1 commit not on origin/release, which has 4 commits not on local. The worktree starts from local release.',
      LOCAL_WORKTREE_BASE_WARNING_SOURCES.diverged,
      'refs/heads/release'
    ),
    sessionId,
  },
};

/** The remote could not be fetched, so the worktree uses the branch already on the machine. */
export const LocalWorktreeBaseFetchFailed: Story = {
  args: {
    message: warningMessage(
      'Fetching origin/release timed out. The worktree starts from the branch state already on this machine.',
      LOCAL_WORKTREE_BASE_WARNING_SOURCES.fetchFailed,
      'refs/heads/release'
    ),
    sessionId,
  },
};

/** The selected remote branch was used; the same-named local branch has commits it lacks. */
export const LocalWorktreeBaseLocalUnused: Story = {
  args: {
    message: warningMessage(
      'Local release has 2 commits not on origin/release. The worktree starts from origin/release as selected, without them.',
      LOCAL_WORKTREE_BASE_WARNING_SOURCES.localUnused,
      'refs/remotes/origin/release'
    ),
    sessionId,
  },
};

/** Older history has no branch meta: the source label is the fallback line. */
export const LocalWorktreeBaseWithoutBranch: Story = {
  args: {
    message: warningMessage(
      'Fetching origin/release timed out. The worktree starts from the branch state already on this machine.',
      LOCAL_WORKTREE_BASE_WARNING_SOURCES.fetchFailed
    ),
    sessionId,
  },
};
