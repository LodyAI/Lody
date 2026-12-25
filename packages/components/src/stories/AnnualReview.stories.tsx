import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import {
  AnnualReviewInvitationCard,
  AnnualReviewReport,
  AnnualReviewShareCard,
} from '@/components/annual-review';
import {
  buildAnnualReviewModel,
  buildSampleAnnualReviewModel,
  type AnnualReviewSource,
} from '@/lib/annual-review';

const sample2026 = {
  ...buildSampleAnnualReviewModel(2026, 'Lody Studio'),
  availableYears: [2025, 2026],
};

const sample2025 = {
  ...buildSampleAnnualReviewModel(2025, 'Lody Studio'),
  availableYears: [2025, 2026],
};

const sparseWorkspace = buildAnnualReviewModel({
  year: 2026,
  workspaceName: 'Fresh Workspace',
  sessions: [
    {
      id: 'sess-1',
      title: 'Bootstrap local agent workflow',
      createdAt: '2026-11-12T14:20:00.000Z',
      lastMessageAt: Date.parse('2026-11-12T15:05:00.000Z'),
      machineId: 'm-1',
      cliType: 'builtin',
      agentType: 'claude',
      isWorktree: true,
      repoFullName: 'LodyAI/lody',
      diffStats: { allChange: { add: 420, del: 85 } },
    },
  ],
  machineNames: new Map([['m-1', 'MacBook Air M3']]),
});

const meta: Meta<typeof AnnualReviewReport> = {
  title: 'Annual Review/Report',
  component: AnnualReviewReport,
  parameters: {
    layout: 'fullscreen',
  },
};

export default meta;
type Story = StoryObj<typeof AnnualReviewReport>;

function InteractiveReportStory({
  initialMode = 'workspace',
}: {
  initialMode?: AnnualReviewSource;
}) {
  const [year, setYear] = useState(2026);
  const [mode, setMode] = useState<AnnualReviewSource>(initialMode);
  const base = year === 2025 ? sample2025 : sample2026;
  const model = { ...base, source: mode };

  return (
    <div style={{ height: '100vh' }}>
      <AnnualReviewReport
        model={model}
        hasWorkspaceData={true}
        mode={mode}
        onModeChange={setMode}
        onYearChange={setYear}
      />
    </div>
  );
}

export const EditorialMonograph: Story = {
  render: () => <InteractiveReportStory initialMode="workspace" />,
};

export const SamplePreviewBanner: Story = {
  render: () => <InteractiveReportStory initialMode="sample" />,
};

export const SparseWorkspace: Story = {
  render: () => (
    <div style={{ height: '100vh' }}>
      <AnnualReviewReport
        model={sparseWorkspace}
        hasWorkspaceData={true}
        mode="workspace"
        onModeChange={fn()}
        onYearChange={fn()}
      />
    </div>
  ),
};

export const ShareCards: Story = {
  render: () => (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))',
        gap: '24px',
        padding: '32px',
        background: 'var(--bg-secondary, #f4f4f2)',
      }}
    >
      <AnnualReviewShareCard model={sample2026} locale="en" tone="light" />
      <AnnualReviewShareCard model={sample2026} locale="en" tone="dark" />
    </div>
  ),
};

export const InvitationCard: Story = {
  render: () => (
    <div style={{ display: 'flex', gap: '24px', padding: '32px', flexWrap: 'wrap' }}>
      <AnnualReviewInvitationCard
        year={2026}
        tone="light"
        teaserSessions={486}
        teaserLines={144_200}
        onOpen={fn()}
        onDismiss={fn()}
      />
      <AnnualReviewInvitationCard
        year={2026}
        tone="dark"
        teaserSessions={486}
        teaserLines={144_200}
        onOpen={fn()}
        onDismiss={fn()}
      />
    </div>
  ),
};
