import type { Meta, StoryObj } from '@storybook/react';
import { useEffect, useMemo, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { KeyboardShortcutsSetting } from '@/components/settings/keyboard-shortcuts-setting';
import { settingsFlat } from '@/components/settings/material.stylex';
import { SettingsPaneHeaderProvider } from '@/components/settings/settings-page-header';
import { settingsSurface as surface } from '@/components/settings/surface';
import { settingsType as type } from '@/components/settings/type.stylex';
import { commands, type Command } from '@/lib/commands';
import { productDarkPalette, productLightPalette } from '@/lib/vscode-theme/lody-ui-palette.stylex';
import { useResolvedTheme } from '@/theme-provider';

if (typeof window !== 'undefined') {
  window.__LODY_ELECTRON__ = true;
  let appFocusBinding: string | null = 'Ctrl+Alt+l';
  window.ipc = {
    invoke: async (channel, ...args) => {
      if (channel === 'app.getGlobalShortcuts') {
        return [
          {
            id: 'app.focus',
            binding: appFocusBinding,
            defaultBinding: 'Ctrl+Alt+l',
          },
        ];
      }
      if (channel === 'app.setGlobalShortcut') {
        const input = args[0] as { id: string; binding: string | null };
        if (input.id === 'app.focus') {
          appFocusBinding = input.binding;
          return { ok: true, binding: appFocusBinding };
        }
        return { ok: false, error: 'invalid' };
      }
      if (channel === 'app.setGlobalShortcutsSuspended') return undefined;
      throw new Error(`unexpected invoke ${channel}`);
    },
    on: () => () => {},
    send: () => {},
  };
}

const styles = stylex.create({
  pane: {
    minHeight: '100vh',
    paddingBlock: space[6],
    paddingInline: space[6],
  },
  header: {
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '760px',
    marginInline: 'auto',
    paddingInline: space[4],
    marginBottom: space[2],
  },
  headerRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    minHeight: '40px',
  },
  headerActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
  headerLead: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: type.leading,
    color: colors.secondaryLabel,
  },
});

const DESKTOP_SHORTCUT_FIXTURES: Array<Omit<Command, 'run'>> = [
  {
    id: 'nav.back',
    titleKey: 'commands.nav.back',
    title: 'Back',
    category: 'Navigation',
    keybindings: ['Mod+['],
  },
  {
    id: 'nav.forward',
    titleKey: 'commands.nav.forward',
    title: 'Forward',
    category: 'Navigation',
    keybindings: ['Mod+]'],
  },
  {
    id: 'today.open',
    titleKey: 'commands.today.open',
    title: 'Open Today',
    category: 'Navigation',
    keybindings: ['Mod+Shift+d'],
  },
  {
    id: 'session.nextTab',
    titleKey: 'commands.session.nextTab',
    title: 'Switch to Next Tab',
    category: 'Navigation',
    keybindings: ['Mod+Shift+.'],
  },
  {
    id: 'session.previousTab',
    titleKey: 'commands.session.previousTab',
    title: 'Switch to Previous Tab',
    category: 'Navigation',
    keybindings: ['Mod+Shift+,'],
  },
  {
    id: 'session.previousVisible',
    titleKey: 'commands.session.previousVisible',
    title: 'Switch to Previous Session',
    category: 'Navigation',
    keybindings: ['Mod+Shift+['],
  },
  {
    id: 'session.nextVisible',
    titleKey: 'commands.session.nextVisible',
    title: 'Switch to Next Session',
    category: 'Navigation',
    keybindings: ['Mod+Shift+]'],
  },
  ...Array.from({ length: 9 }, (_, index) => {
    const slot = index + 1;
    return {
      id: `session.switchToVisible${slot}`,
      titleKey: `commands.session.switchToVisible${slot}`,
      title: `Switch to Session ${slot}`,
      category: 'Navigation' as const,
      keybindings: [`Mod+${slot}`],
    };
  }),
  {
    id: 'session.new',
    titleKey: 'commands.session.new',
    title: 'New Chat',
    category: 'Session',
    keybindings: ['Mod+n'],
  },
  {
    id: 'session.archiveCurrent',
    titleKey: 'commands.session.archiveCurrent',
    title: 'Archive Current Chat',
    category: 'Session',
    keybindings: ['Mod+Alt+a'],
  },
  {
    id: 'session.toggleCurrentPinned',
    titleKey: 'commands.session.toggleCurrentPinned',
    title: 'Toggle Current Chat Pinned',
    category: 'Session',
    keybindings: ['Mod+Alt+p'],
  },
  {
    id: 'session.searchCurrent',
    titleKey: 'commands.session.searchCurrent',
    title: 'Find in Current Chat',
    category: 'Session',
    keybindings: ['Mod+f'],
  },
  {
    id: 'session.renameCurrent',
    titleKey: 'commands.session.renameCurrent',
    title: 'Rename Current Chat',
    category: 'Session',
    keybindings: ['F2'],
  },
  {
    id: 'session.cycleMode',
    titleKey: 'commands.session.cycleMode',
    title: 'Cycle Agent Mode',
    category: 'Session',
    keybindings: ['Shift+Tab'],
  },
  {
    id: 'session.cycleProvider',
    titleKey: 'commands.session.cycleProvider',
    title: 'Cycle ACP Provider',
    category: 'Session',
    keybindings: [],
  },
  {
    id: 'session.cycleModel',
    titleKey: 'commands.session.cycleModel',
    title: 'Cycle Model',
    category: 'Session',
    keybindings: [],
  },
  {
    id: 'session.togglePlan',
    titleKey: 'commands.session.togglePlan',
    title: 'Toggle Plan Mode',
    category: 'Session',
    keybindings: ['Alt+Shift+p'],
  },
  {
    id: 'session.focusInput',
    titleKey: 'commands.session.focusInput',
    title: 'Focus Current Input',
    category: 'Editor',
    keybindings: ['Mod+l'],
  },
  {
    id: 'session.openSlashHub',
    titleKey: 'commands.session.openSlashHub',
    title: 'Open Slash Command Hub',
    category: 'Editor',
    keybindings: ['/'],
  },
  {
    id: 'session.saveCurrentFile',
    titleKey: 'commands.session.saveCurrentFile',
    title: 'Save Current File',
    category: 'Editor',
    keybindings: ['Mod+s'],
  },
  {
    id: 'palette.toggle',
    titleKey: 'commands.palette.toggle',
    title: 'Open Command Palette',
    category: 'View',
    keybindings: ['Mod+k'],
  },
  {
    id: 'app.cycleTheme',
    titleKey: 'commands.app.cycleTheme',
    title: 'Cycle Theme',
    category: 'View',
    keybindings: [],
  },
  {
    id: 'layout.toggleZenMode',
    titleKey: 'commands.layout.toggleZenMode',
    title: 'Toggle Zen Layout',
    category: 'View',
    keybindings: ['Mod+.'],
  },
  {
    id: 'sidebar.toggle',
    titleKey: 'commands.sidebar.toggle',
    title: 'Toggle Sidebar',
    category: 'View',
    keybindings: ['Mod+b'],
  },
  {
    id: 'session.toggleExplorerSidebar',
    titleKey: 'commands.session.toggleExplorerSidebar',
    title: 'Toggle Files and Changes Sidebar',
    category: 'View',
    keybindings: ['Mod+Alt+b'],
  },
  {
    id: 'workspace.openSettings',
    titleKey: 'commands.workspace.openSettings',
    title: 'Open Settings',
    category: 'Workspace',
    keybindings: ['Mod+,'],
  },
];

type StoryFixtureProps = {
  overrides?: Record<string, string[]>;
};

function KeyboardShortcutsStoryShell({ overrides }: StoryFixtureProps) {
  const { t } = useTranslation();
  const resolvedTheme = useResolvedTheme();
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const [leadSlot, setLeadSlot] = useState<HTMLElement | null>(null);
  const [pane, setPane] = useState<HTMLElement | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const disposers = DESKTOP_SHORTCUT_FIXTURES.map((fixture) =>
      commands.register({
        ...fixture,
        when: () => false,
        run: () => {},
      })
    );
    commands.resetAllUserKeybindings();
    if (overrides) {
      for (const [id, bindings] of Object.entries(overrides)) {
        commands.setUserKeybindings(id, bindings);
      }
    }
    setReady(true);
    return () => {
      commands.resetAllUserKeybindings();
      for (const dispose of disposers) dispose();
    };
  }, [overrides]);

  const headerSlots = useMemo(
    () => ({
      actions: actionsSlot,
      lead: leadSlot,
      pane,
    }),
    [actionsSlot, leadSlot, pane]
  );

  return (
    <div
      ref={setPane}
      {...stylex.props(
        resolvedTheme === 'dark' ? productDarkPalette : productLightPalette,
        settingsFlat,
        surface.canvas,
        styles.pane
      )}
    >
      <header {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.headerRow)}>
          <h1 {...stylex.props(surface.pageTitle)}>{t('settings.keyboardShortcuts.title')}</h1>
          <div ref={setActionsSlot} {...stylex.props(styles.headerActions)} />
        </div>
        <p ref={setLeadSlot} {...stylex.props(styles.headerLead)} />
      </header>
      <SettingsPaneHeaderProvider value={headerSlots}>
        {ready ? <KeyboardShortcutsSetting /> : null}
      </SettingsPaneHeaderProvider>
    </div>
  );
}

const meta = {
  title: 'Settings/KeyboardShortcutsSetting',
  component: KeyboardShortcutsStoryShell,
  parameters: {
    layout: 'fullscreen',
  },
} satisfies Meta<typeof KeyboardShortcutsStoryShell>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const WithCustomBindings: Story = {
  args: {
    overrides: {
      'session.switchToVisible3': ['Alt+3'],
      'session.switchToVisible9': [],
      'sidebar.toggle': ['Mod+Shift+b'],
      'session.new': [],
    },
  },
};
