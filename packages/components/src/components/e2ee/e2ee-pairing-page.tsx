import * as stylex from '@stylexjs/stylex';
import { ChevronLeft } from 'lucide-react';
import { useCallback, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { movePageStep } from '@/lib/move-page-step';
import { isElectronRenderer, useElectronFullscreen } from '@/lib/electron';
import { WINDOW_CAPTION_CLEAR_TOP, WindowDragStrip } from '@/ui/window-drag-region';
import { PrivatePairingSurface } from '../pages/e2ee-pairing-shared';

const NARROW = '@media (max-width: 520px)';

const styles = stylex.create({
  // It scrolls by itself: native shells pin the document.
  page: {
    position: 'relative',
    boxSizing: 'border-box',
    height: { default: '100vh', '@supports (height: 100dvh)': '100dvh' },
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    backgroundColor: colors.background,
    color: colors.label,
    paddingInline: { default: space[6], [NARROW]: space[4] },
    paddingBottom: {
      default: `max(${space[8]}, env(safe-area-inset-bottom, 0px))`,
      [NARROW]: `max(${space[4]}, env(safe-area-inset-bottom, 0px))`,
    },
  },
  navigation: {
    display: 'flex',
    justifyContent: 'space-between',
    flexShrink: 0,
    marginInline: `calc(-1 * ${space[2]})`,
  },
  column: {
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '25rem',
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    flexGrow: { default: 0, [NARROW]: 1 },
    marginInline: 'auto',
    marginBlock: { default: 'auto', [NARROW]: 0 },
    paddingTop: space[6],
    outline: 'none',
  },
});

/** The step takes the focus that the pressed button left behind, so it is read out. */
const focusStep = (step: HTMLDivElement) => {
  // The scrolling page survives a step change. A guide always starts at instruction one.
  if (step.parentElement) step.parentElement.scrollTop = 0;
  if (document.activeElement === document.body) step.focus({ preventScroll: true });
};

/**
 * The whole window for one step of getting this device in, with the way back above it. In a
 * desktop window the top row moves the window and holds its buttons, so Back starts below it.
 */
export function E2eePairingPage({
  step,
  stepTestId = 'e2ee-pairing-step',
  onBack,
  backLabel,
  onLater,
  private: isPrivate = true,
  markers,
  children,
}: {
  /** Names the step; another one replaces the page's content and takes focus. */
  step?: string;
  /** Automation id for the step column when `step` is set. */
  stepTestId?: string;
  /** Absent where there is nowhere to go. */
  onBack?: () => void;
  /** Where Back leads when that is not the step before. */
  backLabel?: string;
  onLater?: () => void;
  /** Holds private telemetry and pauses other prompts on pairing surfaces. */
  private?: boolean;
  /** What automation finds the whole page by. */
  markers?: { 'data-testid': string; 'data-control-state': string };
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const fullscreen = useElectronFullscreen();
  const hasWindowRow = isElectronRenderer() && !fullscreen;
  const goingBack = useRef(false);
  const arrive = useCallback((node: HTMLDivElement | null) => {
    if (!node) return undefined;
    focusStep(node);
    const leave = movePageStep(node, goingBack.current ? -20 : 20);
    goingBack.current = false;
    return () => leave?.(goingBack.current ? 12 : -12);
  }, []);
  return (
    <main
      {...markers}
      {...(isPrivate ? { 'data-e2ee-pairing-surface': '' } : {})}
      {...stylex.props(styles.page)}
      style={{
        paddingTop: hasWindowRow ? '2.75rem' : `max(1rem, ${WINDOW_CAPTION_CLEAR_TOP})`,
      }}
    >
      {isPrivate && <PrivatePairingSurface>{null}</PrivatePairingSurface>}
      <WindowDragStrip position="fixed" />
      {onBack && (
        <div {...stylex.props(styles.navigation)}>
          <Button
            variant="ghost"
            data-testid="e2ee-pairing-back"
            onClick={() => {
              goingBack.current = true;
              onBack();
            }}
          >
            <ChevronLeft size={16} aria-hidden="true" />
            {backLabel ?? t('common.back')}
          </Button>
          {onLater && (
            <Button variant="ghost" onClick={onLater}>
              {t('e2ee.recoverySetup.notNow')}
            </Button>
          )}
        </div>
      )}
      <div
        key={step}
        ref={step !== undefined ? arrive : undefined}
        tabIndex={step !== undefined ? -1 : undefined}
        data-testid={step !== undefined ? stepTestId : undefined}
        data-step={step}
        {...stylex.props(styles.column)}
      >
        {children}
      </div>
    </main>
  );
}
