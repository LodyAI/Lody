import * as stylex from '@stylexjs/stylex';
import type { LucideIcon } from 'lucide-react';
import { useContext, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, ease, space, text as type } from '@lody/ui/tokens/scales.stylex';
import { E2eeDrawnCheck } from './e2ee-drawn-check';
import { HomeSetupRows } from './e2ee-setup-list';

const styles = stylex.create({
  row: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingBlock: space[2],
  },
  finished: { color: colors.secondaryLabel, paddingBlock: space[1] },
  // Only finished lines fold, and those hold nothing whose focus ring this would cut off.
  foldable: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    gridTemplateRows: '1fr',
    transitionProperty: 'grid-template-rows, opacity, visibility',
    transitionDuration: {
      default: duration.regular,
      '@media (prefers-reduced-motion: reduce)': '0ms',
    },
    transitionTimingFunction: ease.standard,
  },
  clipped: { minWidth: 0, minHeight: 0, overflow: 'hidden' },
  folded: { gridTemplateRows: '0fr', opacity: 0, visibility: 'hidden' },
  line: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
  },
  label: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    flex: '1 1 10rem',
    minWidth: 0,
  },
  copy: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
  },
  compactCopy: { flexBasis: '8rem', textWrap: 'pretty' },
  title: {
    margin: 0,
    fontSize: type.bodySize,
    lineHeight: type.bodyLeading,
    overflowWrap: 'anywhere',
  },
  homeTitle: {
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
    fontWeight: 500,
    letterSpacing: type.controlTracking,
  },
  text: {
    margin: 0,
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  mark: { flexShrink: 0, color: colors.secondaryLabel },
});

/** One line of an `E2eeSetupList`: what it is, and either a check mark or the way to do it. */
export function E2eeSetupRow({
  icon: Icon,
  title,
  text,
  textRole,
  done = false,
  action,
  children,
}: {
  icon?: LucideIcon;
  title: ReactNode;
  text?: ReactNode;
  /** For a text that changes while the person watches. */
  textRole?: 'status' | 'alert';
  done?: boolean;
  /** One action, replaced by a check when the host reports completion. */
  action?: ReactNode;
  /** What this line needs before its action can work. */
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const home = useContext(HomeSetupRows);
  const [wasDone] = useState(done);
  return (
    <li {...stylex.props(!!home && styles.foldable, home === 'remaining' && done && styles.folded)}>
      {/* Its own box, so a folded line keeps no padding either. */}
      <div {...stylex.props(!!home && done && styles.clipped)}>
        <div {...stylex.props(styles.row, !!home && done && styles.finished)}>
          <div {...stylex.props(styles.line)}>
            <div {...stylex.props(styles.label, home && styles.compactCopy)}>
              {Icon && (
                <Icon
                  size={16}
                  height={home ? type.subheadlineLeading : type.bodyLeading}
                  aria-hidden="true"
                  {...stylex.props(styles.mark)}
                />
              )}
              <div {...stylex.props(styles.copy)}>
                <p {...stylex.props(styles.title, home && (done ? styles.text : styles.homeTitle))}>
                  {title}
                </p>
                {text && (
                  <p role={textRole} {...stylex.props(styles.text)}>
                    {text}
                  </p>
                )}
              </div>
            </div>
            {done ? (
              <E2eeDrawnCheck
                size={16}
                label={t('common.done')}
                // Home shows old results on every visit; only one that arrives there is drawn.
                drawn={!home || !wasDone}
                late={!!home}
                xstyle={styles.mark}
              />
            ) : (
              action
            )}
          </div>
          {children}
        </div>
      </div>
    </li>
  );
}
