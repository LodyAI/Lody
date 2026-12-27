import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import {
  SessionContinuationTweaks,
  type SessionContinuationTweaksProps,
  type SessionContinuationTweaksValue,
} from '@/components/sessions/session-continuation-tweaks';
import { SessionAutomationMenu } from './fixtures/session-automation-menu';

function StatefulTweaks(props: SessionContinuationTweaksProps) {
  const [value, setValue] = useState<SessionContinuationTweaksValue>(props.value);
  return (
    <SessionAutomationMenu>
      <SessionContinuationTweaks
        {...props}
        value={value}
        onChange={(key, checked) => {
          props.onChange(key, checked);
          setValue((current) => ({ ...current, [key]: checked }));
        }}
      />
    </SessionAutomationMenu>
  );
}

const meta = {
  title: 'Sessions/SessionContinuationTweaks',
  component: SessionContinuationTweaks,
  parameters: { layout: 'centered' },
  args: {
    value: {
      recoverCapacity: false,
      archiveAfterMerge: true,
      compactWhenIdle: false,
      autoDeliver: false,
    },
    onChange: fn(),
  },
  render: (args) => <StatefulTweaks {...args} />,
} satisfies Meta<typeof SessionContinuationTweaks>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const QuotaUnavailable: Story = {
  args: {
    capabilities: {
      recoverCapacity: {
        supported: false,
        reason: '当前 Provider 没有可用的额度窗口',
      },
    },
  },
};
