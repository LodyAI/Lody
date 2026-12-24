import { colors as uiColors } from '@lody/ui/tokens/colors.stylex';
import {
  corner as uiCorner,
  radius as uiRadius,
  text as uiText,
} from '@lody/ui/tokens/scales.stylex';
import * as stylex from '@stylexjs/stylex';
import { useState, type ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import type { SessionAutoDelivery, SessionId } from '@lody/shared';
import type { AutoDeliverOptions } from '@lody/shared/automations';
import {
  AutoDeliveryDialog,
  DEFAULT_AUTO_DELIVER_OPTIONS,
  SessionAutoDeliveryNote,
} from '@/components/sessions/session-auto-delivery';
import { useAutoDeliveryDisplay } from '@/components/sessions/use-auto-delivery-display';
import {
  SessionContinuationTweaks,
  type SessionContinuationTweaksValue,
} from '@/components/sessions/session-continuation-tweaks';
import { SessionRowStatusIndicator } from '@/components/sidebar-row-shared';
import { ConversationColumn } from '@/components/shared/conversation-column';

/**
 * Auto delivery across its surfaces: the Info Bar switch and its dialog, the fourth switch
 * under More > Automation, and the in-conversation status line. The sidebar mark
 * shows only when delivery stalled and needs the person.
 */
const meta = {
  title: 'Sessions/SessionAutoDelivery',
  parameters: { layout: 'centered' },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

function Popover({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        width: 340,
        padding: 14,
        borderRadius: 12,
        background: 'var(--popover)',
        color: 'var(--popover-foreground)',
        boxShadow: 'var(--shadow-popover)',
      }}
    >
      {children}
    </div>
  );
}

/** Info Bar → Auto delivery: merge defaults on, merge method is configurable, and multi-PR sessions let you pick PRs. */
export const StartDialog: Story = {
  render: () => (
    <AutoDeliveryDialog
      open
      mode="start"
      prState={{
        kind: 'linked',
        openPullRequests: [
          { url: 'https://github.com/lodyai/lody/pull/3210', label: 'lodyai/lody#3210' },
          { url: 'https://gitlab.com/lodyai/docs/-/merge_requests/18', label: 'lodyai/docs!18' },
        ],
      }}
      onOpenChange={fn()}
      onStart={fn()}
    />
  ),
};

function SlowHostConversation() {
  const [open, setOpen] = useState(true);
  const [enabled, setEnabled] = useState(false);
  const display = useAutoDeliveryDisplay({
    sessionId: 'slow-host' as SessionId,
    status: null,
    enabled,
    setAutoDeliver: (setting) => {
      setEnabled(setting !== false);
      // An unreachable machine: the request never settles.
      return new Promise<boolean>(() => {});
    },
  });
  const [draft, setDraft] = useState('');
  return (
    <div {...stylex.props(themeStyles.glyph)}>
      <ConversationColumn>
        {display.status ? (
          <SessionAutoDeliveryNote
            status={display.status}
            starting={display.starting}
            options={DEFAULT_AUTO_DELIVER_OPTIONS}
            onOptionsChange={display.setAutoDeliver}
            onTurnOff={() => display.setAutoDeliver(false)}
          />
        ) : null}
        <input
          aria-label="Composer"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
      </ConversationColumn>
      <AutoDeliveryDialog
        open={open}
        mode="start"
        prState={{
          kind: 'linked',
          openPullRequests: [
            { url: 'https://github.com/lodyai/lody/pull/3210', label: 'lodyai/lody#3210' },
          ],
        }}
        onOpenChange={setOpen}
        onStart={display.setAutoDeliver}
      />
    </div>
  );
}

/** Start closes the dialog and shows the choice even while the Host never answers. */
export const StartWithUnresponsiveHost: Story = { render: () => <SlowHostConversation /> };

function Tweaks({ on }: { on: boolean }) {
  const [value, setValue] = useState<SessionContinuationTweaksValue>({
    recoverCapacity: false,
    archiveAfterMerge: true,
    compactWhenIdle: false,
    autoDeliver: on,
  });
  const [options, setOptions] = useState<AutoDeliverOptions>({
    ...DEFAULT_AUTO_DELIVER_OPTIONS,
    merge: true,
  });
  return (
    <Popover>
      <SessionContinuationTweaks
        value={value}
        onChange={(key, checked) => setValue((current) => ({ ...current, [key]: checked }))}
        autoDeliverOptions={options}
        onAutoDeliverOptionsChange={setOptions}
      />
    </Popover>
  );
}

/** More → Automation, with Auto delivery off. */
export const AutomationMenuOff: Story = { render: () => <Tweaks on={false} /> };

/** More → Automation, with Auto delivery on and its steps shown under the switch. */
export const AutomationMenuOn: Story = { render: () => <Tweaks on /> };

const STATES: SessionAutoDelivery[] = (
  [
    { state: 'pr' },
    { state: 'ci' },
    {
      state: 'fix',
      attempt: 2,
      prUrl: 'https://github.com/lodyai/lody/pull/3210',
      prIndex: 1,
      prTotal: 2,
    },
    { state: 'conflict', attempt: 1 },
    { state: 'merge' },
    { state: 'ready' },
    { state: 'merged' },
    { state: 'stalled', reason: 'ci_limit' },
    { state: 'stalled', reason: 'merge_blocked' },
    { state: 'stalled', reason: 'no_new_commit' },
    { state: 'stalled', reason: 'request_blocked', blockReason: 'permission_unconfirmed' },
    { state: 'stalled', reason: 'stopped' },
  ] as const
).map((status) => ({ ...status, updatedAt: 1_700_000_000_000 }));

/** The in-conversation line for every state: reuses the shared automation chip and stopped nudge. */
export const ConversationStatusLine: Story = {
  parameters: { layout: 'fullscreen' },
  render: () => (
    <div {...stylex.props(themeStyles.glyph)}>
      <ConversationColumn>
        <div {...stylex.props(themeStyles.notesStack)}>
          {STATES.map((status) => (
            <SessionAutoDeliveryNote
              key={`${status.state}-${status.state === 'stalled' ? status.reason : ''}`}
              status={status}
              now={1_700_000_060_000}
              options={DEFAULT_AUTO_DELIVER_OPTIONS}
              onOptionsChange={fn()}
              onTurnOff={fn()}
              onDismiss={fn()}
              onResume={fn()}
            />
          ))}
        </div>
      </ConversationColumn>
    </div>
  ),
};

/** The sidebar mark: stalled delivery outranks unread, but not working or permission. */
export const SidebarMarks: Story = {
  render: () => (
    <div {...stylex.props(themeStyles.column)}>
      {(
        [
          ['Stalled, needs you', { needsAttention: true }],
          ['Stalled while working', { needsAttention: true, isWorking: true }],
          ['Stalled and unread', { needsAttention: true, hasUnreadMessages: true }],
          ['Unread', { hasUnreadMessages: true }],
          ['Waiting for permission', { isWaitingPermission: true }],
        ] as const
      ).map(([label, flags]) => (
        <div key={label} {...stylex.props(themeStyles.row)}>
          <span>{label}</span>
          <SessionRowStatusIndicator {...flags} />
        </div>
      ))}
    </div>
  ),
};

const themeStyles = stylex.create({
  glyph: {
    width: '720px',
    maxWidth: '100vw',
    backgroundColor: uiColors.background,
    paddingBlock: 'calc(var(--spacing) * 4)',
  },
  notesStack: { display: 'flex', flexDirection: 'column', gap: 'calc(var(--spacing) * 2)' },
  column: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'calc(var(--spacing) * 2)',
    fontSize: uiText.subheadlineSize,
    lineHeight: uiText.subheadlineLeading,
  },
  row: {
    display: 'flex',
    width: 'calc(var(--spacing) * 64)',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: uiRadius.small,
    cornerShape: uiCorner.shape,
    paddingInline: 'calc(var(--spacing) * 2)',
    paddingBlock: 'calc(var(--spacing) * 1)',
  },
});
