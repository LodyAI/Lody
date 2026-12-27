import { Fragment, useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtom } from 'jotai';
import { usePostHog } from '@/lib/posthog-context';
import { Monitor, Moon, SquareTerminal, Sun } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';

import {
  conversationFontSizeAtom,
  DEFAULT_CONVERSATION_FONT_SIZE,
  conversationWideModeAtom,
  extendedCodeLanguagesEnabledAtom,
  fontLigaturesEnabledAtom,
  inlineMathEnabledAtom,
  interfaceFontFamilyAtom,
  normalizeConversationFontSize,
  normalizeTerminalFontSize,
  terminalFontFamilyAtom,
  terminalFontSizeAtom,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  type ConversationFontSize,
} from '@/atoms';
import { MobileAppearanceSettings } from '@/components/mobile/mobile-appearance-settings';
import { MobileAppIconSettings } from '@/components/mobile/mobile-app-icon-settings';
import { buildTerminalFontPreviewFamily } from '@/components/terminal/terminal-theme';
import { useIsMobile } from '@/hooks/use-mobile';
import { listSystemFontFamilies } from '@/lib/local-fonts';
import { Combobox } from '@lody/ui/combobox';
import { NumberField } from '@lody/ui/number-field';
import { Switch } from '@lody/ui/switch';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { LanguageSelector } from '../../i18n';
import { useTheme, type Theme } from '../../theme-provider';
import { settingContainerClass } from '.';
import { CompactRow, CompactSection } from './compact-layout';
import { buildConversationFontSizeChoices } from './conversation-font-size-options';
import { PreviewSelect, type PreviewSelectOption } from './preview-select';

export type SystemFontLoadState = 'idle' | 'loading' | 'loaded' | 'error';

export interface AppearanceSettingsViewProps {
  /**
   * Preferences shows appearance in two places: the everyday choices first
   * (`basic`: theme, language, size, width) and the type and terminal details
   * under Advanced (`display`). Omitted, both are drawn.
   */
  part?: 'basic' | 'display';
  theme: Theme;
  onThemePreview: (value: Theme) => void;
  onThemeCommit: (value: Theme) => void;
  onThemeCancel: () => void;
  conversationFontSize: ConversationFontSize;
  onConversationFontSizeChange: (value: ConversationFontSize) => void;
  conversationWideMode: boolean;
  onConversationWideModeChange: (value: boolean) => void;
  inlineMathEnabled: boolean;
  onInlineMathEnabledChange: (value: boolean) => void;
  extendedCodeLanguagesEnabled: boolean;
  onExtendedCodeLanguagesEnabledChange: (value: boolean) => void;
  isElectron: boolean;
  interfaceFontFamily: string;
  onInterfaceFontFamilyChange: (value: string) => void;
  terminalFontFamily: string;
  onTerminalFontFamilyChange: (value: string) => void;
  systemFontFamilies: string[];
  systemFontLoadState: SystemFontLoadState;
  onSystemFontMenuOpen: () => void;
  terminalFontSize: number;
  onTerminalFontSizeChange: (value: number) => void;
  fontLigaturesEnabled: boolean;
  onFontLigaturesEnabledChange: (value: boolean) => void;
}

function buildSystemFontOptions(
  families: string[],
  selectedFamily: string,
  defaultLabel: string,
  defaultKey: string
): SystemFontOption[] {
  const availableFamilies = families.some(
    (family) => family.toLowerCase() === selectedFamily.toLowerCase()
  )
    ? families
    : selectedFamily
      ? [selectedFamily, ...families]
      : families;

  return [
    { key: defaultKey, value: '', label: defaultLabel },
    ...availableFamilies.map((family) => ({ value: family, label: family })),
  ];
}

interface SystemFontOption {
  value: string;
  label: string;
  key?: string;
}

/** Names shown in the default face: a list of fonts set in themselves is unreadable. */
const DEFAULT_FACE = { fontFamily: 'var(--font-sans-default)' };

const styles = stylex.create({
  /** A picker takes a fixed column on a wide panel and the row on a narrow one. */
  picker: { width: { default: '100%', '@media (min-width: 640px)': '220px' } },
  stepper: { width: '112px' },
  option: { display: 'flex', alignItems: 'center', gap: space[2] },
  optionIcon: { width: '16px', height: '16px', flexShrink: 0 },
  error: { color: colors.destructive },
  /**
   * A picture of the terminal in the terminal's own palette: it is the line of
   * the card that shows what the two rows above it set.
   */
  /** A sample of the terminal, set in the rows' own column. */
  terminal: {
    overflow: 'hidden',
    marginInline: space[4],
    marginBlock: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: 'var(--terminal-background)',
    color: 'var(--terminal-foreground)',
  },
  terminalBar: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    height: '24px',
    paddingInline: space[3],
    backgroundColor: 'color-mix(in oklab, var(--terminal-background), black 10%)',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: 'color-mix(in oklab, var(--terminal-foreground) 60%, transparent)',
  },
  terminalBarIcon: { width: '12px', height: '12px', flexShrink: 0 },
  terminalLine: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    height: '44px',
    paddingInline: space[3],
    lineHeight: 1.2,
  },
  terminalFace: (fontFamily: string, fontSize: string) => ({ fontFamily, fontSize }),
  terminalPrompt: { flexShrink: 0, color: 'var(--terminal-ansi-green)' },
  terminalCommand: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  terminalCursor: {
    flexShrink: 0,
    width: '0.5em',
    height: '1em',
    backgroundColor: 'var(--terminal-cursor)',
    opacity: 0.8,
  },
});

/**
 * A system font, picked from every installed family.
 *
 * It opens like the Selects above it — one kind of control down the column —
 * and the list it opens starts with a search field, because it is every family
 * on the machine. The first time the list opens is what loads the families.
 */
function SystemFontCombobox({
  value,
  options,
  onChange,
  onOpen,
  searchPlaceholder,
  emptyText,
  'aria-label': ariaLabel,
}: {
  value: string;
  options: SystemFontOption[];
  onChange: (family: string) => void;
  onOpen: () => void;
  searchPlaceholder: string;
  emptyText: string;
  'aria-label': string;
}) {
  const selected = options.find((option) => option.value === value) ?? options[0] ?? null;
  return (
    <Combobox.Root
      items={options}
      value={selected}
      itemToStringLabel={(option: SystemFontOption) => option.label}
      isItemEqualToValue={(left: SystemFontOption, right: SystemFontOption) =>
        left.value === right.value
      }
      onValueChange={(option: SystemFontOption | null) => {
        if (option) onChange(option.value);
      }}
      onOpenChange={(open) => {
        if (open) onOpen();
      }}
    >
      <div {...stylex.props(styles.picker)}>
        <Combobox.Button aria-label={ariaLabel} style={DEFAULT_FACE} />
      </div>
      <Combobox.Content
        search={
          <Combobox.Search
            aria-label={searchPlaceholder}
            placeholder={searchPlaceholder}
            style={DEFAULT_FACE}
          />
        }
        empty={<Combobox.Empty>{emptyText}</Combobox.Empty>}
      >
        {(option: SystemFontOption) => (
          <Combobox.Item key={option.key ?? option.value} value={option}>
            <span style={DEFAULT_FACE}>{option.label}</span>
          </Combobox.Item>
        )}
      </Combobox.Content>
    </Combobox.Root>
  );
}

export function AppearanceSettingsView({
  theme,
  onThemePreview,
  onThemeCommit,
  onThemeCancel,
  conversationFontSize,
  onConversationFontSizeChange,
  conversationWideMode,
  onConversationWideModeChange,
  inlineMathEnabled,
  onInlineMathEnabledChange,
  extendedCodeLanguagesEnabled,
  onExtendedCodeLanguagesEnabledChange,
  isElectron,
  interfaceFontFamily,
  onInterfaceFontFamilyChange,
  terminalFontFamily,
  onTerminalFontFamilyChange,
  systemFontFamilies,
  systemFontLoadState,
  onSystemFontMenuOpen,
  terminalFontSize,
  onTerminalFontSizeChange,
  fontLigaturesEnabled,
  onFontLigaturesEnabledChange,
  part,
}: AppearanceSettingsViewProps) {
  const showBasic = part !== 'display';
  const showDisplay = part !== 'basic';
  const { t } = useTranslation();

  const themeOptions: PreviewSelectOption<Theme>[] = [
    {
      value: 'light',
      label: (
        <span {...stylex.props(styles.option)}>
          <Sun {...stylex.props(styles.optionIcon)} />
          <span>{t('settings.theme.light')}</span>
        </span>
      ),
    },
    {
      value: 'dark',
      label: (
        <span {...stylex.props(styles.option)}>
          <Moon {...stylex.props(styles.optionIcon)} />
          <span>{t('settings.theme.dark')}</span>
        </span>
      ),
    },
    {
      value: 'system',
      label: (
        <span {...stylex.props(styles.option)}>
          <Monitor {...stylex.props(styles.optionIcon)} />
          <span>{t('settings.theme.system')}</span>
        </span>
      ),
    },
  ];

  const conversationFontSizeOptions = useMemo<PreviewSelectOption<string>[]>(
    () =>
      buildConversationFontSizeChoices().map(({ value, labelKey }) => ({
        value,
        label: t(labelKey),
      })),
    [t]
  );

  const defaultFontLabel = t('settings.terminal.fontFamily.placeholder', 'Default');
  const interfaceFontOptions = useMemo(
    () =>
      buildSystemFontOptions(
        systemFontFamilies,
        interfaceFontFamily,
        defaultFontLabel,
        'interface-font-default'
      ),
    [defaultFontLabel, interfaceFontFamily, systemFontFamilies]
  );
  const terminalFontOptions = useMemo(
    () =>
      buildSystemFontOptions(
        systemFontFamilies,
        terminalFontFamily,
        defaultFontLabel,
        'terminal-font-default'
      ),
    [defaultFontLabel, systemFontFamilies, terminalFontFamily]
  );

  const fontLoadStatus =
    systemFontLoadState === 'loading' ? (
      <span>{t('settings.terminal.fontFamily.loading', 'Loading system fonts...')}</span>
    ) : systemFontLoadState === 'error' ? (
      <span {...stylex.props(styles.error)}>
        {t(
          'settings.terminal.fontFamily.unavailable',
          'System fonts could not be loaded. Reopen the menu to try again.'
        )}
      </span>
    ) : null;

  const Column = part ? Fragment : 'div';
  return (
    <Column {...(part ? {} : { className: settingContainerClass })}>
      {showBasic ? (
        <CompactSection title={t('settings.tabs.appearance', 'Appearance')}>
          <CompactRow searchId="pref-theme" label={t('settings.theme.label')}>
            <div {...stylex.props(styles.picker)}>
              <PreviewSelect
                aria-label={t('settings.theme.label')}
                value={theme}
                options={themeOptions}
                onPreview={onThemePreview}
                onCommit={onThemeCommit}
                onCancel={onThemeCancel}
              />
            </div>
          </CompactRow>
          <CompactRow searchId="pref-language" label={t('settings.language.label')}>
            <div {...stylex.props(styles.picker)}>
              <LanguageSelector />
            </div>
          </CompactRow>
          <CompactRow
            searchId="pref-font-size"
            label={t('settings.conversationFontSize.label', 'Font size')}
          >
            <div {...stylex.props(styles.picker)}>
              <PreviewSelect
                aria-label={t('settings.conversationFontSize.label', 'Font size')}
                value={String(normalizeConversationFontSize(conversationFontSize))}
                options={conversationFontSizeOptions}
                onCommit={(value) => onConversationFontSizeChange(Number(value))}
              />
            </div>
          </CompactRow>
          <CompactRow
            searchId="pref-wide-mode"
            label={t('settings.conversationWideMode.label', 'Full width')}
          >
            <Switch
              checked={conversationWideMode}
              onCheckedChange={onConversationWideModeChange}
              aria-label={t('settings.conversationWideMode.label', 'Full width')}
            />
          </CompactRow>
        </CompactSection>
      ) : null}

      {showDisplay ? (
        <CompactSection title={t('settings.appearance.sections.text', 'Text')}>
          {isElectron ? (
            <CompactRow
              searchId="pref-interface-font"
              label={t('settings.interfaceFontFamily.label', 'Interface font')}
              helper={fontLoadStatus}
            >
              <SystemFontCombobox
                value={interfaceFontFamily}
                options={interfaceFontOptions}
                onChange={onInterfaceFontFamilyChange}
                onOpen={onSystemFontMenuOpen}
                aria-label={t('settings.interfaceFontFamily.label', 'Interface font')}
                searchPlaceholder={t(
                  'settings.terminal.fontFamily.searchPlaceholder',
                  'Search system fonts...'
                )}
                emptyText={t('settings.terminal.fontFamily.empty', 'No matching fonts')}
              />
            </CompactRow>
          ) : null}
          <CompactRow
            searchId="pref-inline-math"
            label={t('settings.inlineMath.label', 'Render inline math')}
            info={t('settings.inlineMath.helper', 'Typeset $...$ and \\(...\\) in Markdown.')}
          >
            <Switch
              checked={inlineMathEnabled}
              onCheckedChange={onInlineMathEnabledChange}
              aria-label={t('settings.inlineMath.label', 'Render inline math')}
            />
          </CompactRow>
          <CompactRow
            searchId="pref-extended-code-languages"
            label={t('settings.extendedCodeLanguages.label', 'Extended code languages')}
            info={t(
              'settings.extendedCodeLanguages.helper',
              'Adds syntax grammars for more code languages. Each grammar loads when first used and can slow that render.'
            )}
          >
            <Switch
              checked={extendedCodeLanguagesEnabled}
              onCheckedChange={onExtendedCodeLanguagesEnabledChange}
              aria-label={t('settings.extendedCodeLanguages.label', 'Extended code languages')}
            />
          </CompactRow>
          <CompactRow
            searchId="pref-font-ligatures"
            label={t('settings.fontLigatures.label', 'Font ligatures')}
            info={t(
              'settings.fontLigatures.helper',
              'Applies to conversation, code, and tool output.'
            )}
          >
            <Switch
              checked={fontLigaturesEnabled}
              onCheckedChange={onFontLigaturesEnabledChange}
              aria-label={t('settings.fontLigatures.label', 'Font ligatures')}
            />
          </CompactRow>
        </CompactSection>
      ) : null}

      {showDisplay && isElectron ? (
        <CompactSection title={t('settings.terminal.title', 'Terminal')}>
          <CompactRow
            searchId="pref-terminal-font"
            label={t('settings.terminal.fontFamily.label', 'Font')}
            helper={fontLoadStatus}
          >
            <SystemFontCombobox
              value={terminalFontFamily}
              options={terminalFontOptions}
              onChange={onTerminalFontFamilyChange}
              onOpen={onSystemFontMenuOpen}
              aria-label={t('settings.terminal.fontFamily.label', 'Font')}
              searchPlaceholder={t(
                'settings.terminal.fontFamily.searchPlaceholder',
                'Search system fonts...'
              )}
              emptyText={t('settings.terminal.fontFamily.empty', 'No matching fonts')}
            />
          </CompactRow>
          <CompactRow
            searchId="pref-terminal-font-size"
            label={t('settings.terminal.fontSize.label', 'Font size')}
          >
            {/* A size somebody nudges, so the range owns the clamp and the steppers
                rather than a bare number box parsing what was typed. */}
            <NumberField.Root
              {...stylex.props(styles.stepper)}
              value={terminalFontSize}
              min={TERMINAL_FONT_SIZE_MIN}
              max={TERMINAL_FONT_SIZE_MAX}
              step={1}
              onValueChange={(next) => {
                if (next != null) onTerminalFontSizeChange(normalizeTerminalFontSize(next));
              }}
            >
              <NumberField.Group>
                <NumberField.Input
                  aria-label={t('settings.terminal.fontSize.label', 'Font size')}
                />
                <NumberField.Decrement
                  aria-label={t('settings.terminal.fontSize.decrease', 'Decrease font size')}
                />
                <NumberField.Increment
                  aria-label={t('settings.terminal.fontSize.increase', 'Increase font size')}
                />
              </NumberField.Group>
            </NumberField.Root>
          </CompactRow>
          <div
            aria-label={t('settings.terminal.preview', 'Terminal preview')}
            {...stylex.props(styles.terminal)}
          >
            <div {...stylex.props(styles.terminalBar)}>
              <SquareTerminal {...stylex.props(styles.terminalBarIcon)} aria-hidden="true" />
              <span>lody</span>
            </div>
            <div
              {...stylex.props(
                styles.terminalLine,
                styles.terminalFace(
                  buildTerminalFontPreviewFamily(terminalFontFamily),
                  `${(terminalFontSize * conversationFontSize) / DEFAULT_CONVERSATION_FONT_SIZE}px`
                )
              )}
            >
              <span {...stylex.props(styles.terminalPrompt)} aria-hidden="true">
                $
              </span>
              <span {...stylex.props(styles.terminalCommand)}>lody daemon start</span>
              <span {...stylex.props(styles.terminalCursor)} aria-hidden="true" />
            </div>
          </div>
        </CompactSection>
      ) : null}
      {showBasic ? <MobileAppIconSettings layout={isElectron ? 'desktop' : 'mobile'} /> : null}
    </Column>
  );
}

/** Appearance settings with their live state, for Preferences. */
export function DesktopAppearanceSettings({ part }: { part?: 'basic' | 'display' }) {
  const { theme, setTheme, previewTheme } = useTheme();
  const [conversationFontSize, setConversationFontSize] = useAtom(conversationFontSizeAtom);
  const [conversationWideMode, setConversationWideMode] = useAtom(conversationWideModeAtom);
  const [inlineMathEnabled, setInlineMathEnabled] = useAtom(inlineMathEnabledAtom);
  const [extendedCodeLanguagesEnabled, setExtendedCodeLanguagesEnabled] = useAtom(
    extendedCodeLanguagesEnabledAtom
  );
  const [interfaceFontFamily, setInterfaceFontFamily] = useAtom(interfaceFontFamilyAtom);
  const [terminalFontFamily, setTerminalFontFamily] = useAtom(terminalFontFamilyAtom);
  const [terminalFontSize, setTerminalFontSize] = useAtom(terminalFontSizeAtom);
  const [fontLigaturesEnabled, setFontLigaturesEnabled] = useAtom(fontLigaturesEnabledAtom);
  const [systemFontFamilies, setSystemFontFamilies] = useState<string[]>([]);
  const [systemFontLoadState, setSystemFontLoadState] = useState<SystemFontLoadState>('idle');
  const isElectron = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;
  const savedThemeRef = useRef<Theme>(theme);
  const postHog = usePostHog();

  const handleConversationFontSizeChange = useCallback(
    (next: ConversationFontSize) => {
      if (next !== conversationFontSize) {
        capturePostHogEvent(postHog, 'settings/font_size_changed', {
          from: conversationFontSize,
          to: next,
        });
      }
      setConversationFontSize(next);
    },
    [conversationFontSize, postHog, setConversationFontSize]
  );

  const handleThemePreview = useCallback(
    (value: Theme) => {
      previewTheme(value);
    },
    [previewTheme]
  );
  const handleThemeCommit = useCallback(
    (value: Theme) => {
      savedThemeRef.current = value;
      setTheme(value);
    },
    [setTheme]
  );
  const handleThemeCancel = useCallback(() => {
    setTheme(savedThemeRef.current);
  }, [setTheme]);

  const handleSystemFontMenuOpen = useCallback(() => {
    if (systemFontLoadState === 'loading' || systemFontLoadState === 'loaded') return;

    const fontRequest = listSystemFontFamilies();
    setSystemFontLoadState('loading');
    void fontRequest
      .then((families) => {
        setSystemFontFamilies(families);
        setSystemFontLoadState('loaded');
      })
      .catch((error: unknown) => {
        console.warn('Failed to enumerate system fonts', error);
        setSystemFontLoadState('error');
      });
  }, [systemFontLoadState]);

  return (
    <AppearanceSettingsView
      theme={theme}
      onThemePreview={handleThemePreview}
      onThemeCommit={handleThemeCommit}
      onThemeCancel={handleThemeCancel}
      conversationFontSize={conversationFontSize}
      onConversationFontSizeChange={handleConversationFontSizeChange}
      conversationWideMode={conversationWideMode}
      onConversationWideModeChange={setConversationWideMode}
      inlineMathEnabled={inlineMathEnabled}
      onInlineMathEnabledChange={setInlineMathEnabled}
      extendedCodeLanguagesEnabled={extendedCodeLanguagesEnabled}
      onExtendedCodeLanguagesEnabledChange={setExtendedCodeLanguagesEnabled}
      isElectron={isElectron}
      interfaceFontFamily={interfaceFontFamily}
      onInterfaceFontFamilyChange={setInterfaceFontFamily}
      terminalFontFamily={terminalFontFamily}
      onTerminalFontFamilyChange={setTerminalFontFamily}
      systemFontFamilies={systemFontFamilies}
      systemFontLoadState={systemFontLoadState}
      onSystemFontMenuOpen={handleSystemFontMenuOpen}
      terminalFontSize={terminalFontSize}
      onTerminalFontSizeChange={setTerminalFontSize}
      fontLigaturesEnabled={fontLigaturesEnabled}
      onFontLigaturesEnabledChange={setFontLigaturesEnabled}
      part={part}
    />
  );
}

export function AppearanceSettingsComponent() {
  const isMobile = useIsMobile();
  return isMobile ? <MobileAppearanceSettings /> : <DesktopAppearanceSettings />;
}
