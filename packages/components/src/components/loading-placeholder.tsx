import type { ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { Spinner } from '@lody/ui/spinner';
import { BootLoadingIndicator, BootShell } from '@/components/boot-shell';
import { themeColors } from '../style/theme-colors.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeSpace,
} from '../style/theme-scale.stylex';

const styles = stylex.create({
  content: {
    position: 'relative',
    display: 'flex',
    height: '100%',
    minHeight: 0,
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'hsl(var(--background))',
    color: colors.secondaryLabel,
  },
  viewport: {
    display: 'flex',
    minHeight: '100dvh',
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: themeColors.background,
    padding: themeSpace[6],
    color: themeColors.mutedForeground,
  },
  column: {
    display: 'flex',
    maxWidth: '24rem',
    flexDirection: 'column',
    alignItems: 'center',
    gap: themeSpace[3],
    textAlign: 'center',
  },
  /**
   * `space-y-1` between the title and the description: the description sits one
   * step below the title, and the last statement gives the step back.
   */
  title: {
    marginBottom: { default: themeSpace[1], ':last-child': 0 },
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    fontWeight: themeFontWeight.medium,
    textWrap: 'balance',
    color: themeColors.foreground,
  },
  description: {
    marginInline: 'auto',
    maxWidth: '320px',
    fontSize: themeFontSize.xs,
    lineHeight: themeSpace[5],
    textWrap: 'pretty',
  },
  contentDescription: {
    marginTop: themeSpace[1],
    textWrap: 'pretty',
  },
  action: {
    marginTop: themeSpace[3],
  },
});

export function LoadingPlaceholder({
  title = 'Loading',
  description = '',
  variant = 'viewport',
  startsNow = false,
  action,
}: {
  title?: string;
  description?: string;
  /**
   * `boot` is for the boot/auth gates between the window's first frame and the
   * workspace layout: it continues the boot shell painted by `index.html`, with
   * this copy under the mark. `viewport` fills the viewport where that frame is
   * not continued. `content` fills an already-mounted workspace pane so the
   * sidebar and workspace identity remain stable during scoped synchronization.
   */
  variant?: 'boot' | 'viewport' | 'content';
  /**
   * A `content` wait that begins inside a running page rather than continuing the
   * boot frame: the mark fades in after a beat, so a wait that ends quickly shows
   * only the empty pane instead of flashing the mark.
   */
  startsNow?: boolean;
  action?: ReactNode;
}) {
  if (variant === 'boot') {
    return (
      <BootShell
        status={
          <>
            <div data-testid="workspace-loading" className="lody-boot-shell__status-title">
              {title}
            </div>
            {description ? <div>{description}</div> : null}
            {action ? <div {...stylex.props(styles.action)}>{action}</div> : null}
          </>
        }
      />
    );
  }

  if (variant === 'content') {
    return (
      <div {...stylex.props(styles.content)} data-loading-placeholder-scope="content">
        <BootLoadingIndicator
          elapsedMs={startsNow ? 0 : undefined}
          status={
            <>
              <div data-testid="workspace-loading" className="lody-boot-shell__status-title">
                {title}
              </div>
              {description ? (
                <div {...stylex.props(styles.description, styles.contentDescription)}>
                  {description}
                </div>
              ) : null}
              {action ? <div {...stylex.props(styles.action)}>{action}</div> : null}
            </>
          }
        />
      </div>
    );
  }

  return (
    <div {...stylex.props(styles.viewport)} data-loading-placeholder-scope={variant}>
      <div {...stylex.props(styles.column)} role="status" aria-live="polite">
        <Spinner diameter="calc(var(--spacing) * 5)" aria-hidden />
        <div>
          <div {...stylex.props(styles.title)}>{title}</div>
          {description ? <div {...stylex.props(styles.description)}>{description}</div> : null}
          {action ? <div {...stylex.props(styles.action)}>{action}</div> : null}
        </div>
      </div>
    </div>
  );
}
