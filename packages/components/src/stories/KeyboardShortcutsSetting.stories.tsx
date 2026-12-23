import type { Meta, StoryObj } from '@storybook/react';
import { useEffect, useMemo, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import {
  GLOBAL_SHORTCUT_DEFAULTS,
  type GlobalShortcutId,
  type SetGlobalShortcutInput,
} from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { KeyboardShortcutsSetting } from '@/components/settings/keyboard-shortcuts-setting';
import { settingsFlat } from '@/components/settings/material.stylex';
import { SettingsPaneHeaderProvider } from '@/components/settings/settings-page-header';
import { settingsSurface as surface } from '@/components/settings/surface';
import { settingsType as type } from '@/components/settings/type.stylex';
import { commands, registerBuiltInCommands, unregisterBuiltInCommands } from '@/lib/commands';
import { __resetPlatformCacheForTests } from '@/lib/commands/platform';
import { productDarkPalette, productLightPalette } from '@/lib/vscode-theme/lody-ui-palette.stylex';
import { useResolvedTheme } from '@/theme-provider';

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
  const overridesKey = useMemo(() => JSON.stringify(overrides ?? null), [overrides]);

  useEffect(() => {
    registerBuiltInCommands();
    commands.resetAllUserKeybindings();
    if (overrides) {
      for (const [id, bindings] of Object.entries(overrides)) {
        commands.setUserKeybindings(id, bindings);
      }
    }
    setReady(true);
    return () => {
      commands.resetAllUserKeybindings();
      unregisterBuiltInCommands();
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
        {ready ? <KeyboardShortcutsSetting key={overridesKey} /> : null}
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
  beforeEach: () => {
    const previousElectron = window.__LODY_ELECTRON__;
    const previousIpc = window.ipc;
    const bindings: Record<GlobalShortcutId, string | null> = { ...GLOBAL_SHORTCUT_DEFAULTS };

    window.__LODY_ELECTRON__ = true;
    __resetPlatformCacheForTests();
    window.ipc = {
      invoke: async (channel, ...args) => {
        if (channel === 'app.getGlobalShortcuts') {
          return (Object.keys(GLOBAL_SHORTCUT_DEFAULTS) as GlobalShortcutId[]).map((id) => ({
            id,
            binding: bindings[id],
            defaultBinding: GLOBAL_SHORTCUT_DEFAULTS[id],
          }));
        }
        if (channel === 'app.setGlobalShortcut') {
          const input = args[0] as SetGlobalShortcutInput;
          if (input.id in GLOBAL_SHORTCUT_DEFAULTS) {
            bindings[input.id] = input.binding;
            return { ok: true, binding: bindings[input.id] };
          }
          return { ok: false, error: 'invalid' };
        }
        if (
          channel === 'app.setGlobalShortcutsSuspended' ||
          channel === 'app.setNativeTheme' ||
          channel === 'app.setStartupThemeSource'
        ) {
          return undefined;
        }
        throw new Error(`unexpected invoke ${channel}`);
      },
      on: () => () => {},
      send: () => {},
    };

    return () => {
      window.__LODY_ELECTRON__ = previousElectron;
      window.ipc = previousIpc;
      __resetPlatformCacheForTests();
    };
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
