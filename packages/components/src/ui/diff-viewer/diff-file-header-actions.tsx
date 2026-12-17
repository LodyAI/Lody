import { useState, type MouseEvent, type PointerEvent } from 'react';
import { Check, Copy, FileText } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';

import { withClassName } from '@/lib/stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import { themeRadius, themeSpace } from '../../style/theme-scale.stylex';
import { useWindowClipboard } from '@/lib/popup-window-context';

export type DiffFileHeaderActionsProps = {
  readonly path: string;
  readonly onOpenFile?: (path: string) => void;
  readonly className?: string;
  readonly xstyle?: stylex.StyleXStyles;
};

const styles = stylex.create({
  actions: { display: 'flex', flexShrink: 0, alignItems: 'center', gap: themeSpace[0.5] },
  button: {
    display: 'flex',
    height: themeSpace[6],
    width: themeSpace[6],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.sm,
    color: {
      default: themeColors.mutedForeground,
      '@media (hover: hover)': { ':hover': themeColors.foreground },
    },
    backgroundColor: {
      default: null,
      '@media (hover: hover)': { ':hover': themeColors.hover },
    },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: 'var(--default-transition-duration, 150ms)',
    transitionTimingFunction:
      'var(--default-transition-timing-function, cubic-bezier(0.4, 0, 0.2, 1))',
  },
  glyph: { height: themeSpace[3.5], width: themeSpace[3.5] },
});

function stopHeaderTrigger(event: MouseEvent | PointerEvent): void {
  event.stopPropagation();
}

export function DiffFileHeaderActions({
  path,
  onOpenFile,
  className,
  xstyle,
}: DiffFileHeaderActionsProps) {
  const { copyTextToClipboard } = useWindowClipboard();
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = (event: MouseEvent<HTMLButtonElement>) => {
    stopHeaderTrigger(event);
    if (!path) {
      return;
    }
    void copyTextToClipboard(path).then(
      () => {
        setCopied(true);
        window.setTimeout(() => {
          setCopied(false);
        }, 2000);
      },
      () => undefined
    );
  };

  const handleOpen = (event: MouseEvent<HTMLButtonElement>) => {
    stopHeaderTrigger(event);
    onOpenFile?.(path);
  };

  return (
    <div {...withClassName(stylex.props(styles.actions, xstyle), className)}>
      <button
        type="button"
        onPointerDown={stopHeaderTrigger}
        onClick={handleCopy}
        title={t('sessions.fileViewer.copyPath', 'Copy file path')}
        aria-label={t('sessions.fileViewer.copyPath', 'Copy file path')}
        {...stylex.props(styles.button)}
      >
        {copied ? (
          <Check {...stylex.props(styles.glyph)} aria-hidden="true" />
        ) : (
          <Copy {...stylex.props(styles.glyph)} aria-hidden="true" />
        )}
      </button>
      {onOpenFile ? (
        <button
          type="button"
          onPointerDown={stopHeaderTrigger}
          onClick={handleOpen}
          title={t('sessions.fileViewer.openFile', 'Open file')}
          aria-label={t('sessions.fileViewer.openFile', 'Open file')}
          {...stylex.props(styles.button)}
        >
          <FileText {...stylex.props(styles.glyph)} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
