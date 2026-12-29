import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import { LODY_MEMORY_PROVIDER_ID, type MachineId, type MemoryBinding } from '@lody/shared';
import { space } from '@lody/ui/tokens/scales.stylex';
import { BotSettingView } from '@/components/settings/bot-setting';
import { settingsFlat } from '@/components/settings/material.stylex';
import { SettingsPaneHeaderProvider } from '@/components/settings/settings-page-header';
import { settingsSurface as surface } from '@/components/settings/surface';
import { productDarkPalette, productLightPalette } from '@/lib/vscode-theme/lody-ui-palette.stylex';
import { useTheme } from '@/theme-provider';
import { SettingsStoryProviders } from './settings-story-shell';

const storyStyles = stylex.create({
  shell: {
    minHeight: '100vh',
    paddingBlock: space[6],
    paddingInline: space[4],
  },
  header: {
    maxWidth: '760px',
    marginInline: 'auto',
    paddingInline: space[4],
    paddingBottom: space[2],
  },
  headerRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  headerActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
  },
  headerLead: {
    margin: 0,
    marginTop: space[1],
    fontSize: '13px',
    color: 'var(--lody-secondary-label, inherit)',
  },
});

const SAMPLE_AVATAR_SVG =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">' +
      '<rect width="120" height="120" fill="#efe4d2"/>' +
      '<circle cx="60" cy="48" r="24" fill="#d9a66c"/>' +
      '<path d="M24 114c4-24 22-36 36-36s32 12 36 36z" fill="#4f8074"/>' +
      '</svg>'
  );

const INITIAL_SOUL = `# 塞尔达

## Identity & Voice

核心性格特征
- 简洁直接，优先给结论和可执行方案。
- 修改代码前先确认上下文，不擅自扩大改动范围。`;

function BotSettingsStoryCanvas({ flat = true }: { flat?: boolean }) {
  const { resolvedTheme } = useTheme();
  const [pane, setPane] = useState<HTMLDivElement | null>(null);
  const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null);
  const [leadSlot, setLeadSlot] = useState<HTMLParagraphElement | null>(null);
  const [name, setName] = useState('塞尔达');
  const [soul, setSoul] = useState(INITIAL_SOUL);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(SAMPLE_AVATAR_SVG);
  const [memoryBinding, setMemoryBinding] = useState<MemoryBinding | undefined>({
    providerId: LODY_MEMORY_PROVIDER_ID,
    memoryId: 'mem-zelda',
  });

  const content = (
    <BotSettingView
      hasBot
      initialName={name}
      initialSoul={soul}
      initialAvatarUrl={avatarUrl}
      initialMemoryBinding={memoryBinding ?? null}
      memoryBinding={memoryBinding ?? null}
      onMemoryBindingChange={setMemoryBinding}
      targetMachineId={'machine-studio' as MachineId}
      machineName="lz's mac studio"
      agentName="Pi"
      onSave={(next) => {
        setName(next.name);
        setSoul(next.soul);
        setAvatarUrl(next.avatarUrl);
      }}
      onOpenBot={() => {}}
      onNewConversation={() => {}}
    />
  );

  return (
    <SettingsStoryProviders>
      <div
        ref={setPane}
        {...stylex.props(
          resolvedTheme === 'dark' ? productDarkPalette : productLightPalette,
          flat && settingsFlat,
          surface.canvas,
          storyStyles.shell
        )}
      >
        {flat ? (
          <>
            <header {...stylex.props(storyStyles.header)}>
              <div {...stylex.props(storyStyles.headerRow)}>
                <h1 {...stylex.props(surface.pageTitle)}>个人助手</h1>
                <div ref={setActionsSlot} {...stylex.props(storyStyles.headerActions)} />
              </div>
              <p ref={setLeadSlot} {...stylex.props(storyStyles.headerLead)} />
            </header>
            <SettingsPaneHeaderProvider value={{ pane, actions: actionsSlot, lead: leadSlot }}>
              {content}
            </SettingsPaneHeaderProvider>
          </>
        ) : (
          content
        )}
      </div>
    </SettingsStoryProviders>
  );
}

const meta = {
  title: 'Settings/BotSettings',
  component: BotSettingsStoryCanvas,
  parameters: {
    layout: 'fullscreen',
  },
} satisfies Meta<typeof BotSettingsStoryCanvas>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DesktopFlat: Story = {
  args: {
    flat: true,
  },
};

export const MobileCard: Story = {
  args: {
    flat: false,
  },
};
