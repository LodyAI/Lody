import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { composeStories } from '@storybook/react';
import { Suspense, lazy } from 'react';

const storyLayout = stylex.create({
  grid: {
    display: 'grid',
    'grid-template-columns': 'minmax(0,1fr) minmax(0,1.25fr)',
    gap: 'calc(var(--spacing) * 8)',
    'background-color': 'hsl(var(--background) / 1)',
    padding: 'calc(var(--spacing) * 8)',
  },
  stack: {
    display: 'flex',
    'min-width': 'calc(var(--spacing) * 0)',
    'flex-direction': 'column',
    gap: 'calc(var(--spacing) * 6)',
  },
});

// Defer importing the composed settings stories until this story mounts so
// Storybook's sibling preload under `Design System/` does not pull the full
// settings module graph into lightweight stories such as UI Gallery.
const LazySettingsMaterialStudyContent = lazy(async () => {
  const [accountSettingsStories, accountMachinesOverviewStories, generalSettingsStories] =
    await Promise.all([
      import('./AccountSettings.stories'),
      import('./AccountMachinesOverview.stories'),
      import('./GeneralSettings.stories'),
    ]);
  const { OwnerView } = composeStories(accountSettingsStories);
  const { Default: MachinesOverview } = composeStories(accountMachinesOverviewStories);
  const { Desktop: General } = composeStories(generalSettingsStories);

  function SettingsMaterialStudyContent() {
    return (
      <div data-settings-surface="" {...stylex.props(storyLayout.grid)}>
        <div {...stylex.props(storyLayout.stack)}>
          <General />
          <OwnerView />
        </div>
        <div {...stylex.props(storyLayout.stack)}>
          <MachinesOverview />
        </div>
      </div>
    );
  }

  return { default: SettingsMaterialStudyContent };
});

/**
 * Real settings surfaces, side by side, inside the `data-settings-surface` scope the
 * desktop settings pane puts them in — which is what turns their cards white. A
 * standalone settings story renders outside that scope and shows gray cards the app
 * never draws, so the container language is judged here rather than there.
 */
function SettingsMaterialStudy() {
  return (
    <Suspense fallback={null}>
      <LazySettingsMaterialStudyContent />
    </Suspense>
  );
}

const meta = {
  title: 'Design System/Settings Material Study',
  component: SettingsMaterialStudy,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof SettingsMaterialStudy>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Light: Story = {};
