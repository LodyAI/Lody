import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { isElectronRenderer, useElectronFullscreen } from '@/lib/electron';
import { WINDOW_CAPTION_CLEAR_TOP, WindowDragStrip } from '@/ui/window-drag-region';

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
  },
});

/**
 * The whole window for one step of an encrypted workspace. In a desktop window the top row
 * moves the window and holds its buttons, so the step starts below it.
 */
export function E2eeStepPage({ children }: { children: ReactNode }) {
  const fullscreen = useElectronFullscreen();
  const hasWindowRow = isElectronRenderer() && !fullscreen;
  return (
    <main
      {...stylex.props(styles.page)}
      style={{
        paddingTop: hasWindowRow ? '2.75rem' : `max(1rem, ${WINDOW_CAPTION_CLEAR_TOP})`,
      }}
    >
      <WindowDragStrip position="fixed" />
      <div {...stylex.props(styles.column)}>{children}</div>
    </main>
  );
}
