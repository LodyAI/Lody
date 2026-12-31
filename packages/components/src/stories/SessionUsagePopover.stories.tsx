import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState, type CSSProperties } from 'react';
import { PopupContainerProvider } from '@lody/ui/popup-container';
import { getRateLimitEntryKey, getServerNow } from '@lody/shared';

import { SessionUsagePopover } from '@/components/sessions/session-usage-popover';

const resetIn = (seconds: number) => Math.floor(getServerNow() / 1000) + seconds;

const codexLimits = {
  [getRateLimitEntryKey('codex', 'codex')]: {
    planName: 'ChatGPT Plus',
    limitId: 'codex',
    scope: { providerId: 'codex' },
    windows: [
      {
        usedPercent: 18,
        windowDurationSeconds: 5 * 60 * 60,
        resetsAtEpochSeconds: resetIn(2 * 60 * 60),
      },
      {
        usedPercent: 42,
        windowDurationSeconds: 7 * 24 * 60 * 60,
        resetsAtEpochSeconds: resetIn(4 * 24 * 60 * 60),
      },
    ],
  },
};

const meta = {
  title: 'Sessions/SessionUsagePopover',
  component: SessionUsagePopover,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  args: {
    agentType: 'codex',
    modelId: 'gpt-5.4',
    modelLabel: 'GPT-5.4',
  },
} satisfies Meta<typeof SessionUsagePopover>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ContextAndQuota: Story = {
  args: {
    contextWindowUsage: { size: 256_000, used: 81_920 },
    rateLimits: codexLimits,
  },
};

export const ContextOnly: Story = {
  args: {
    contextWindowUsage: { size: 200_000, used: 168_000 },
  },
};

export const Compacting: Story = {
  args: {
    contextWindowUsage: { size: 200_000, used: 168_000 },
    rateLimits: codexLimits,
    isContextCompacting: true,
  },
};

export const QuotaOnly: Story = {
  args: {
    rateLimits: codexLimits,
    showRateLimitWithoutContext: true,
  },
};

export const Refreshing: Story = {
  args: {
    rateLimits: codexLimits,
    showRateLimitWithoutContext: true,
    onRefreshQuota: () => new Promise((resolve) => setTimeout(() => resolve(true), 2500)),
  },
};

export const WeeklyOnly: Story = {
  args: {
    contextWindowUsage: { size: 258_000, used: 119_000 },
    rateLimits: {
      [getRateLimitEntryKey('codex', 'codex')]: {
        planName: 'ChatGPT Plus',
        limitId: 'codex',
        scope: { providerId: 'codex' },
        windows: [
          {
            usedPercent: 29,
            windowDurationSeconds: 7 * 24 * 60 * 60,
            resetsAtEpochSeconds: resetIn(5 * 24 * 60 * 60),
          },
        ],
      },
    },
  },
};

export const FiveHourOnly: Story = {
  args: {
    modelId: 'gpt-5.5',
    modelLabel: '5.5',
    contextWindowUsage: { size: 258_000, used: 152_000 },
    rateLimits: {
      [getRateLimitEntryKey('codex', 'codex')]: {
        planName: 'ChatGPT Plus',
        limitId: 'codex',
        scope: { providerId: 'codex' },
        windows: [
          {
            usedPercent: 29,
            windowDurationSeconds: 5 * 60 * 60,
            resetsAtEpochSeconds: resetIn(2 * 60 * 60),
          },
        ],
      },
    },
  },
};

export const Unavailable: Story = {
  args: {
    contextWindowUsage: undefined,
    rateLimits: {},
  },
};

export const ClaudeFableWeekly: Story = {
  args: {
    agentType: 'claude',
    modelId: 'claude-fable-5',
    modelLabel: 'Fable',
    showRateLimitWithoutContext: true,
    rateLimits: {
      [getRateLimitEntryKey('claude', 'claude')]: {
        limitId: 'claude',
        scope: { providerId: 'claude' },
        planName: 'Max',
        windows: [
          { usedPercent: 12, windowDurationSeconds: 18_000, resetsAtEpochSeconds: resetIn(3600) },
          {
            usedPercent: 30,
            windowDurationSeconds: 604_800,
            resetsAtEpochSeconds: resetIn(172800),
          },
          {
            label: 'Fable',
            usedPercent: 67,
            windowDurationSeconds: 604_800,
            resetsAtEpochSeconds: resetIn(172800),
          },
        ],
      },
    },
  },
};

export const CompactingContextOnly: Story = {
  args: {
    contextWindowUsage: { size: 200_000, used: 168_000 },
    rateLimits: null,
    isContextCompacting: true,
  },
};

function LocalUsageFixture() {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  return (
    <div
      ref={setHost}
      data-usage-local-surface
      style={{ minHeight: 400, '--spacing': '6px', '--radius-xl': '19px' } as CSSProperties}
    >
      <PopupContainerProvider container={host}>
        <SessionUsagePopover
          agentType="codex"
          contextWindowUsage={{ size: 200_000, used: 168_000 }}
          rateLimits={null}
        />
      </PopupContainerProvider>
    </div>
  );
}
export const LocalSurface: Story = { render: () => <LocalUsageFixture /> };

function DesktopStripResponsiveFixture() {
  const widths = [680, 520, 420, 260];
  const urgentLimits = {
    [getRateLimitEntryKey('codex', 'codex')]: {
      planName: 'ChatGPT Plus',
      limitId: 'codex',
      scope: { providerId: 'codex' },
      windows: [
        {
          usedPercent: 52,
          windowDurationSeconds: 5 * 60 * 60,
          resetsAtEpochSeconds: resetIn(2 * 60 * 60),
        },
        {
          usedPercent: 89,
          windowDurationSeconds: 7 * 24 * 60 * 60,
          resetsAtEpochSeconds: resetIn(4 * 24 * 60 * 60),
        },
      ],
    },
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {widths.map((width) => (
        <div key={width} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 12, opacity: 0.7 }}>{width}px (healthy vs urgent 89% used)</div>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            <SessionUsagePopover
              agentType="codex"
              modelId="gpt-5.4"
              modelLabel="GPT-5.4"
              contextWindowUsage={{ size: 256_000, used: 174_080 }}
              rateLimits={codexLimits}
              showRateLimitWithoutContext
              displayMode="desktop-strip"
              stripLayoutBudget={{
                containerWidth: width,
                leftNaturalWidth: 220,
                leftUnshrinkableWidth: 140,
                hasTruncatingLeftLabel: true,
              }}
            />
            <SessionUsagePopover
              agentType="codex"
              modelId="gpt-5.4"
              modelLabel="GPT-5.4"
              contextWindowUsage={{ size: 256_000, used: 174_080 }}
              rateLimits={urgentLimits}
              showRateLimitWithoutContext
              displayMode="desktop-strip"
              stripLayoutBudget={{
                containerWidth: width,
                leftNaturalWidth: 220,
                leftUnshrinkableWidth: 140,
                hasTruncatingLeftLabel: true,
              }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

export const DesktopStripResponsive: Story = {
  render: () => <DesktopStripResponsiveFixture />,
};
