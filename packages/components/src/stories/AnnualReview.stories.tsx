import { useCallback, useState } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { Meta, StoryObj } from '@storybook/react';
import * as stylex from '@stylexjs/stylex';
import { fn } from 'storybook/test';
import { Button } from '@lody/ui/button';
import {
  annualReviewOpenAtom,
  annualReviewOriginAtom,
  openAnnualReviewAtom,
} from '@/atoms/annual-review';
import { AnnualReviewInvitationCard } from '@/components/annual-review/annual-review-prompt';
import { BlankPaper, EmptyPaper, SinceYouCame } from '@/components/annual-review/since-you-came';
import { EndingSection } from '@/components/annual-review/ending/ending-section';
import {
  KeepsakeCard,
  type KeepsakeInHand,
} from '@/components/annual-review/keepsake/keepsake-card';
import { AnnualReviewSheet } from '@/components/annual-review/annual-review-dialog';
import { buildDayFrames } from '@/components/annual-review/film/day-frames';
import { atNight } from '@/components/annual-review/dusk';
import { paper } from '@/components/annual-review/paper.stylex';
import { buildStoryCopy } from '@/components/annual-review/story-copy';
import type { RunExport } from '@/components/annual-review/export-button';
import type {
  JellyfishId,
  SinceYouCameStory,
  StoryIdentity,
  StoryQuotes,
} from '@/lib/annual-review';
import { useResolvedTheme } from '@/theme-provider';
import {
  firstDayStory,
  IDENTITY,
  NEWCOMER_QUOTES,
  newcomerStory,
  tokensFor,
  UNNAMED_IDENTITY,
  YEAR_QUOTES,
  yearStory,
} from './since-you-came-fixture';

const styles = stylex.create({
  window: { width: '100vw', height: '100vh' },
  sheet: { width: '100%', height: '100%', minHeight: 0 },
  behind: { display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end', padding: '32px' },
  paper: {
    containerType: 'size',
    overflowY: 'auto',
    backgroundColor: paper.ground,
    color: paper.ink,
    fontSize: '17px',
  },
  breathStage: {
    display: 'grid',
    gridTemplateRows: '1fr auto',
    placeItems: 'center',
    gap: '16px',
    width: '100vw',
    height: '100vh',
    padding: '24px',
    boxSizing: 'border-box',
    backgroundColor: paper.ground,
    color: paper.ink,
  },
  breathCard: {
    height: 'min(78vh, 720px)',
    aspectRatio: '1.36 / 1.78',
  },
  breathControls: {
    display: 'flex',
    gap: '10px',
    alignItems: 'center',
  },
});

const runExport: RunExport = (operation) =>
  operation(
    () => {},
    async () => {}
  );

function Page({
  build,
  quotes = {},
  identity = IDENTITY,
  jellyfish,
  usage = true,
  fill = false,
}: {
  readonly build: () => SinceYouCameStory;
  readonly quotes?: StoryQuotes;
  readonly identity?: StoryIdentity;
  readonly jellyfish?: JellyfishId;
  /** Off: a workspace whose usage cannot be read. */
  readonly usage?: boolean;
  /** Take the size of the sheet around it instead of the window. */
  readonly fill?: boolean;
}) {
  const [story] = useState(() => (jellyfish ? { ...build(), jellyfish } : build()));
  const [tokens] = useState(() => (usage ? tokensFor(story) : null));
  return (
    <div {...stylex.props(fill ? styles.sheet : styles.window)}>
      <SinceYouCame
        story={story}
        quotes={quotes}
        tokens={tokens}
        identity={identity}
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

/** Press the button: the story comes out of it, and closing sends it back there. */
function OverTheWorkspacePage() {
  const [open, setOpen] = useAtom(annualReviewOpenAtom);
  const origin = useAtomValue(annualReviewOriginAtom);
  const openReview = useSetAtom(openAnnualReviewAtom);
  return (
    <div {...stylex.props(styles.window, styles.behind)}>
      <Button variant="primary" size="small" onClick={(event) => openReview(event.currentTarget)}>
        Take a look
      </Button>
      <AnnualReviewSheet open={open} origin={origin} onClose={() => setOpen(false)}>
        <Page build={yearStory} quotes={YEAR_QUOTES} fill />
      </AnnualReviewSheet>
    </div>
  );
}

export const OverTheWorkspace: StoryObj = { render: () => <OverTheWorkspacePage /> };
export const CameThreeWeeksAgo: Story = { args: { build: newcomerStory, quotes: NEWCOMER_QUOTES } };
export const HereForAYear: Story = { args: { build: yearStory, quotes: YEAR_QUOTES } };
export const WithoutUsage: Story = {
  args: { build: yearStory, quotes: YEAR_QUOTES, usage: false },
};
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

/** The last picture by itself, without scrolling through the film. */
function EndingPage({
  build,
  identity = IDENTITY,
}: {
  readonly build: () => SinceYouCameStory;
  readonly identity?: StoryIdentity;
}) {
  const { t, i18n } = useTranslation();
  const [story] = useState(build);
  const [hidden, setHidden] = useState(false);
  const copy = buildStoryCopy({
    story,
    identity,
    frames: buildDayFrames(story),
    quotes: {},
    tokens: tokensFor(story),
    hidden,
    locale: i18n.language.replace('_', '-'),
    t,
  });
  return (
    <div {...atNight(styles.window, styles.paper)}>
      <EndingSection
        story={story}
        workspace={copy.workspace}
        copy={copy.ending}
        card={copy.keepsake}
        hidden={hidden}
        onHiddenChange={setHidden}
        still={window.matchMedia('(prefers-reduced-motion: reduce)').matches}
        runExport={runExport}
      />
    </div>
  );
}

export const Ending: StoryObj = { render: () => <EndingPage build={yearStory} /> };
export const EndingAfterThreeWeeks: StoryObj = {
  render: () => <EndingPage build={newcomerStory} />,
};
/** No logo and nobody's name, and a workspace called something long. */
export const EndingInALongName: StoryObj = {
  render: () => <EndingPage build={yearStory} identity={UNNAMED_IDENTITY} />,
};
export const EndingOnTheFirstDay: StoryObj = {
  render: () => <EndingPage build={firstDayStory} />,
};

/** Close-up of the keepsake card for testing step-by-step breath condensation and wiping. */
function KeepsakeBreathPage() {
  const { t, i18n } = useTranslation();
  const [story] = useState(yearStory);
  const [card, setCard] = useState<KeepsakeInHand | null>(null);
  const handleReady = useCallback((next: KeepsakeInHand | null) => setCard(next), []);
  const copy = buildStoryCopy({
    story,
    identity: IDENTITY,
    frames: buildDayFrames(story),
    quotes: {},
    tokens: tokensFor(story),
    hidden: false,
    locale: i18n.language.replace('_', '-'),
    t,
  });
  return (
    <div {...atNight(styles.breathStage)}>
      <div {...stylex.props(styles.breathCard)}>
        <KeepsakeCard
          story={story}
          copy={copy.keepsake}
          still={false}
          glare
          onReady={handleReady}
        />
      </div>
      <div {...stylex.props(styles.breathControls)}>
        <Button variant="primary" size="small" onClick={() => card?.fog?.breathe()}>
          Breathe once
        </Button>
        <Button variant="secondary" size="small" onClick={() => card?.fog?.reset(true)}>
          Replay auto breaths
        </Button>
        <Button variant="secondary" size="small" onClick={() => card?.fog?.reset(false)}>
          Clear card
        </Button>
      </div>
    </div>
  );
}

export const KeepsakeBreath: StoryObj = {
  render: () => <KeepsakeBreathPage />,
};
