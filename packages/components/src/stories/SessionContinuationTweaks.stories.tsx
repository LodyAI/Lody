import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import { SessionContinuationTweaks } from '@/components/sessions/session-continuation-tweaks';
import { SessionAutomationMenu } from './fixtures/session-automation-menu';

const meta = {
  title: 'Sessions/SessionContinuationTweaks',
  component: SessionContinuationTweaks,
  parameters: { layout: 'padded' },
  args: {
    value: {
      recoverCapacity: false,
      archiveAfterMerge: true,
      compactWhenIdle: false,
      autoDeliver: false,
    },
    onChange: fn(),
  },
  render: (args) => <SessionAutomationMenu {...args} />,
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
