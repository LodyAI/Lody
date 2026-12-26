import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import * as stylex from '@stylexjs/stylex';
import { fn } from 'storybook/test';
import { Button } from '@lody/ui/button';
import { AnnualReviewInvitationCard } from '@/components/annual-review/annual-review-prompt';
import { BlankPaper, EmptyPaper, SinceYouCame } from '@/components/annual-review/since-you-came';
import { AnnualReviewSheet } from '@/components/annual-review/annual-review-dialog';
import type { RunExport } from '@/components/annual-review/export-button';
import type { JellyfishId, SinceYouCameStory, StoryQuotes } from '@/lib/annual-review';
import { useResolvedTheme } from '@/theme-provider';
import {
  firstDayStory,
  NEWCOMER_QUOTES,
  newcomerStory,
  YEAR_QUOTES,
  yearStory,
} from './since-you-came-fixture';

const styles = stylex.create({
  window: { width: '100vw', height: '100vh' },
  sheet: { width: '100%', height: '100%', minHeight: 0 },
  behind: { padding: '24px' },
});

const runExport: RunExport = (operation) =>
  operation(
    () => {},
    async () => {}
  );

function Page({
  build,
  quotes = {},
  jellyfish,
  fill = false,
}: {
  readonly build: () => SinceYouCameStory;
  readonly quotes?: StoryQuotes;
  readonly jellyfish?: JellyfishId;
  /** Take the size of the sheet around it instead of the window. */
  readonly fill?: boolean;
}) {
  const [story] = useState(() => (jellyfish ? { ...build(), jellyfish } : build()));
  return (
    <div {...stylex.props(fill ? styles.sheet : styles.window)}>
      <SinceYouCame
        story={story}
        quotes={quotes}
        dark={useResolvedTheme() === 'dark'}
        noteOwner="storybook"
        runExport={runExport}
      />
    </div>
  );
}

const meta: Meta<typeof Page> = {
  title: 'Annual Review/Since you came',
  component: Page,
  parameters: { layout: 'fullscreen' },
  argTypes: {
    build: { control: false },
    jellyfish: {
      control: 'select',
      options: [
        'night-architect',
        'conductor',
        'dawn-walker',
        'ribbon-weaver',
        'branch-gardener',
        'fleet-pilot',
        'deep-craftsman',
        'lighthouse-keeper',
      ] satisfies JellyfishId[],
    },
  },
};
export default meta;
type Story = StoryObj<typeof Page>;

function OverTheWorkspacePage() {
  const [open, setOpen] = useState(true);
  return (
    <div {...stylex.props(styles.behind)}>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        Open
      </Button>
      <AnnualReviewSheet open={open} onClose={() => setOpen(false)}>
        <Page build={yearStory} quotes={YEAR_QUOTES} fill />
      </AnnualReviewSheet>
    </div>
  );
}

export const OverTheWorkspace: StoryObj = { render: () => <OverTheWorkspacePage /> };
export const CameThreeWeeksAgo: Story = { args: { build: newcomerStory, quotes: NEWCOMER_QUOTES } };
export const HereForAYear: Story = { args: { build: yearStory, quotes: YEAR_QUOTES } };
export const FirstDay: Story = { args: { build: firstDayStory } };

const invitation = { days: 23, sessions: 41, onOpen: fn(), onDismiss: fn() };

function NothingYetPage() {
  const dark = useResolvedTheme() === 'dark';
  return (
    <div {...stylex.props(styles.window)}>
      <EmptyPaper dark={dark} onStart={fn()} />
    </div>
  );
}

export const NothingYet: StoryObj = {
  render: () => <NothingYetPage />,
};
function LoadingPage() {
  const dark = useResolvedTheme() === 'dark';
  return (
    <div {...stylex.props(styles.window)}>
      <BlankPaper dark={dark} />
    </div>
  );
}

export const Loading: StoryObj = {
  render: () => <LoadingPage />,
};
export const Invitation: StoryObj = {
  parameters: { layout: 'centered' },
  render: () => <AnnualReviewInvitationCard tone="light" {...invitation} />,
};
export const InvitationAtNight: StoryObj = {
  parameters: { layout: 'centered' },
  render: () => <AnnualReviewInvitationCard tone="dark" {...invitation} />,
};
