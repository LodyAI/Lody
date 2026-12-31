import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Monitor, Moon, Sun } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useTheme, type Theme } from '../../../theme-provider';
import { OnboardingShell, OnboardingBackButton, OnboardingNextButton } from '../onboarding-shell';
import { onboardingSurface as surface } from './surface';

// Swatch surfaces use fixed light/dark preview palettes so each mode card stays
// true to the appearance it represents regardless of the active app theme.
const styles = stylex.create({
  options: {
    display: 'grid',
    gridTemplateColumns: {
      default: '1fr',
      '@media (min-width: 640px)': 'repeat(3, minmax(0, 1fr))',
    },
    gap: '10px',
  },
  option: {
    position: 'relative',
    gap: '10px',
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
  },
  swatch: {
    position: 'relative',
    display: 'flex',
    width: '100%',
    height: '58px',
    overflow: 'hidden',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    boxShadow: `0 0 0 1px color-mix(in oklab, ${colors.label} 12%, transparent)`,
  },
  swatchHalf: {
    display: 'flex',
    flexBasis: '50%',
    flexGrow: 1,
    height: '100%',
    overflow: 'hidden',
  },
  swatchSidebar: {
    width: '30%',
    height: '100%',
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    paddingBlock: '7px',
    paddingInline: '5px',
  },
  swatchSidebarLight: {
    backgroundColor: '#f1f4f6',
    boxShadow: 'inset -1px 0 0 #e2e8ec',
  },
  swatchSidebarDark: {
    backgroundColor: '#111316',
    boxShadow: 'inset -1px 0 0 #23272e',
  },
  swatchCanvas: {
    flexGrow: 1,
    height: '100%',
    display: 'flex',
    flexDirection: 'column',
    gap: '5px',
    paddingBlock: '8px',
    paddingInline: '7px',
  },
  swatchCanvasLight: {
    backgroundColor: '#ffffff',
  },
  swatchCanvasDark: {
    backgroundColor: '#191c20',
  },
  swatchDots: {
    display: 'flex',
    gap: '2px',
    marginBlockEnd: '2px',
  },
  swatchDot: {
    width: '3px',
    height: '3px',
    borderRadius: radius.full,
  },
  swatchDotLight: {
    backgroundColor: '#cbd5dc',
  },
  swatchDotDark: {
    backgroundColor: '#3a404a',
  },
  swatchBar: {
    height: '3.5px',
    borderRadius: '2px',
  },
  swatchBarStrong: {
    width: '62%',
  },
  swatchBarSoft: {
    width: '86%',
  },
  swatchBarShort: {
    width: '48%',
  },
  swatchBarStrongLight: {
    backgroundColor: '#cfd8df',
  },
  swatchBarSoftLight: {
    backgroundColor: '#e6ecf0',
  },
  swatchBarStrongDark: {
    backgroundColor: '#3a414c',
  },
  swatchBarSoftDark: {
    backgroundColor: '#272c34',
  },
  labelRow: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[1.5],
  },
  check: {
    position: 'absolute',
    insetBlockStart: space[2],
    insetInlineEnd: space[2],
    width: '16px',
    height: '16px',
  },
  checkGlyph: { width: '10px', height: '10px' },
});

function MiniWindowChrome({ tone }: { tone: 'light' | 'dark' }) {
  const isDark = tone === 'dark';
  const dotTone = isDark ? styles.swatchDotDark : styles.swatchDotLight;
  const strongBarTone = isDark ? styles.swatchBarStrongDark : styles.swatchBarStrongLight;
  const softBarTone = isDark ? styles.swatchBarSoftDark : styles.swatchBarSoftLight;

  return (
    <>
      <span
        data-theme-swatch-tone={tone}
        {...stylex.props(
          styles.swatchSidebar,
          isDark ? styles.swatchSidebarDark : styles.swatchSidebarLight
        )}
      >
        <span {...stylex.props(styles.swatchDots)}>
          <span {...stylex.props(styles.swatchDot, dotTone)} />
          <span {...stylex.props(styles.swatchDot, dotTone)} />
        </span>
        <span {...stylex.props(styles.swatchBar, styles.swatchBarStrong, strongBarTone)} />
        <span {...stylex.props(styles.swatchBar, styles.swatchBarSoft, softBarTone)} />
      </span>
      <span
        {...stylex.props(
          styles.swatchCanvas,
          isDark ? styles.swatchCanvasDark : styles.swatchCanvasLight
        )}
      >
        <span {...stylex.props(styles.swatchBar, styles.swatchBarStrong, strongBarTone)} />
        <span {...stylex.props(styles.swatchBar, styles.swatchBarSoft, softBarTone)} />
        <span {...stylex.props(styles.swatchBar, styles.swatchBarShort, softBarTone)} />
      </span>
    </>
  );
}

function ThemeModeSwatch({ mode }: { mode: Theme }) {
  if (mode === 'system') {
    return (
      <span data-theme-swatch={mode} {...stylex.props(styles.swatch)} aria-hidden>
        <span {...stylex.props(styles.swatchHalf)}>
          <MiniWindowChrome tone="light" />
        </span>
        <span {...stylex.props(styles.swatchHalf)}>
          <MiniWindowChrome tone="dark" />
        </span>
      </span>
    );
  }
  return (
    <span data-theme-swatch={mode} {...stylex.props(styles.swatch)} aria-hidden>
      <MiniWindowChrome tone={mode} />
    </span>
  );
}

interface ModeOption {
  value: Theme;
  labelKey: string;
  labelDefault: string;
  Icon: (props: { className?: string; style?: React.CSSProperties }) => React.JSX.Element;
}

const MODE_OPTIONS: ModeOption[] = [
  {
    value: 'light',
    labelKey: 'onboarding.theme.light',
    labelDefault: 'Light',
    Icon: (props) => <Sun {...props} strokeWidth={1.6} />,
  },
  {
    value: 'dark',
    labelKey: 'onboarding.theme.dark',
    labelDefault: 'Dark',
    Icon: (props) => <Moon {...props} strokeWidth={1.6} />,
  },
  {
    value: 'system',
    labelKey: 'onboarding.theme.system',
    labelDefault: 'System',
    Icon: (props) => <Monitor {...props} strokeWidth={1.6} />,
  },
];

export interface ThemeScreenViewProps {
  /** Selected mode (light/dark/system). */
  mode: Theme;
  onModeChange: (next: Theme) => void;
  onBack: () => void;
  onNext: () => void;
}

// Click commits; hover does NOT preview (per design feedback).
export function ThemeScreenView({ mode, onModeChange, onBack, onNext }: ThemeScreenViewProps) {
  const { t } = useTranslation();
  const modeHeadingId = useId();

  return (
    <OnboardingShell
      stepKey="theme"
      size="wide"
      title={t('onboarding.theme.title', 'Pick a look')}
      description={t('onboarding.theme.description', 'Choose light, dark, or follow your system.')}
      secondaryAction={<OnboardingBackButton onClick={onBack} />}
      primaryAction={<OnboardingNextButton onClick={onNext} />}
    >
      <div {...stylex.props(surface.stackTight)}>
        <div id={modeHeadingId} {...stylex.props(surface.groupLabel)}>
          {t('onboarding.theme.modeHeading', 'Mode')}
        </div>
        <div role="radiogroup" aria-labelledby={modeHeadingId} {...stylex.props(styles.options)}>
          {MODE_OPTIONS.map((option) => {
            const selected = mode === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => onModeChange(option.value)}
                {...stylex.props(
                  surface.tile,
                  surface.tileHover,
                  surface.tileColumn,
                  styles.option,
                  selected && surface.tileSelected
                )}
              >
                <ThemeModeSwatch mode={option.value} />
                <span {...stylex.props(styles.labelRow)}>
                  <option.Icon
                    {...stylex.props(
                      surface.icon16,
                      selected ? surface.iconAccent : surface.iconMuted
                    )}
                  />
                  <span>{t(option.labelKey, option.labelDefault)}</span>
                </span>
                {selected ? (
                  <span {...stylex.props(surface.selectedMark, styles.check)}>
                    <Check {...stylex.props(styles.checkGlyph)} />
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>
    </OnboardingShell>
  );
}

interface ThemeScreenProps {
  onBack: () => void;
  onNext: () => void;
}

/**
 * Container that wires the global appearance mode. The app ships a single
 * light palette (Lody Light) and a single dark palette (Vesper); the choice
 * here is light, dark, or follow the OS. Click commits — no hover preview,
 * since that proved jarring during onboarding.
 */
export function ThemeScreen({ onBack, onNext }: ThemeScreenProps) {
  const { theme, setTheme } = useTheme();

  return (
    <ThemeScreenView
      mode={theme}
      onModeChange={(next) => setTheme(next)}
      onBack={onBack}
      onNext={onNext}
    />
  );
}
