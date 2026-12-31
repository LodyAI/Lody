import { useState, type ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import {
  SessionContinuationTweaks,
  type SessionContinuationTweaksProps,
  type SessionContinuationTweaksValue,
} from '@/components/sessions/session-continuation-tweaks';

function Card({ children }: { children: ReactNode }) {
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

function StatefulTweaks(props: SessionContinuationTweaksProps) {
  const [value, setValue] = useState<SessionContinuationTweaksValue>(props.value);
  return (
    <Card>
      <SessionContinuationTweaks
        {...props}
        value={value}
        onChange={(key, checked) => {
          props.onChange(key, checked);
          setValue((current) => ({ ...current, [key]: checked }));
        }}
      />
    </Card>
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
    compactWhenIdleOptions: null,
    compactDetection: {
      nativeCompact: 'supported',
      context: { used: 42_000, size: 200_000 },
      promptCache: {
        retention: 'short',
        ttlMs: 300_000,
        warm: true,
        lastSettledAtUnixMs: 1_790_000_000_000,
        expiresAtUnixMs: 1_790_000_300_000,
        compactedSince: false,
        observedAt: 1_790_000_000_000,
      },
    },
    onChange: fn(),
  },
  render: (args) => <StatefulTweaks {...args} />,
} satisfies Meta<typeof SessionContinuationTweaks>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const CompactEnabled: Story = {
  args: {
    value: {
      recoverCapacity: false,
      archiveAfterMerge: true,
      compactWhenIdle: true,
      autoDeliver: false,
    },
    compactWhenIdleOptions: {
      contextTokens: 160_000,
      cacheTtlMs: 300_000,
      leadTimeMs: 60_000,
    },
  },
};

export const CompactUnavailable: Story = {
  args: {
    compactDetection: {
      nativeCompact: 'unavailable',
      context: { used: 42_000, size: 200_000 },
      promptCache: {
        retention: 'short',
        ttlMs: 300_000,
        warm: true,
        compactedSince: false,
      },
    },
  },
};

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
