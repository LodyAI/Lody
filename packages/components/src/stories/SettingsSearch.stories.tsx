import type { Meta, StoryObj } from '@storybook/react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  SettingsSearchInput,
  SettingsSearchResultsList,
} from '@/components/settings/settings-search';
import {
  buildSettingsSearchEntries,
  searchSettingsEntries,
  type SettingsSearchContext,
} from '@/components/settings/settings-search-index';
import { SETTINGS_TAB_CONFIGS } from '@/components/settings/settings-tabs';
import { SettingsStoryProviders } from './settings-story-shell';

const STORY_CONTEXT: SettingsSearchContext = {
  isElectron: true,
  isMobile: false,
  isNative: false,
  isNativeIOS: false,
  developerModeEnabled: false,
  botModeEnabled: false,
  schedulesAllowed: true,
  conversationSearchAvailable: true,
  queuedMessageBehavior: 'queue',
  e2eeWorkspacesAvailable: true,
  hasCapability: () => true,
};

function SettingsSearchDemo({
  initialQuery,
  variant,
}: {
  initialQuery: string;
  variant: 'sidebar' | 'mobile';
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState(initialQuery);
  const [activeIndex, setActiveIndex] = useState(0);
  const entries = buildSettingsSearchEntries(
    SETTINGS_TAB_CONFIGS,
    { ...STORY_CONTEXT, isMobile: variant === 'mobile' },
    (key, defaultValue) => (defaultValue !== undefined ? t(key, defaultValue) : t(key))
  );
  const results = searchSettingsEntries(entries, query);

  return (
    <div style={{ width: variant === 'sidebar' ? '260px' : '375px', padding: '12px' }}>
      <SettingsSearchInput
        value={query}
        onChange={(next) => {
          setQuery(next);
          setActiveIndex(0);
        }}
        onClear={() => {
          setQuery('');
          setActiveIndex(0);
        }}
        size={variant === 'mobile' ? 'medium' : 'small'}
      />
      <div style={{ marginTop: '8px' }}>
        <SettingsSearchResultsList
          query={query}
          results={results}
          tabs={SETTINGS_TAB_CONFIGS}
          activeIndex={activeIndex}
          variant={variant}
          onActiveIndexChange={setActiveIndex}
          onSelect={() => {}}
          onClear={() => setQuery('')}
        />
      </div>
    </div>
  );
}

const meta: Meta<typeof SettingsSearchDemo> = {
  title: 'Settings/SettingsSearch',
  component: SettingsSearchDemo,
  decorators: [
    (Story) => (
      <SettingsStoryProviders>
        <Story />
      </SettingsStoryProviders>
    ),
  ],
};

export default meta;

type Story = StoryObj<typeof SettingsSearchDemo>;

export const SidebarMatches: Story = {
  args: {
    initialQuery: 'font',
    variant: 'sidebar',
  },
};

export const SidebarEmpty: Story = {
  args: {
    initialQuery: 'nonexistent-setting',
    variant: 'sidebar',
  },
};

export const MobileMatches: Story = {
  args: {
    initialQuery: 'theme',
    variant: 'mobile',
  },
};
