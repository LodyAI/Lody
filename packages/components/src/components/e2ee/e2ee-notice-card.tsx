import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text as type } from '@lody/ui/tokens/scales.stylex';

const styles = stylex.create({
  card: {
    boxSizing: 'border-box',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[3],
    rowGap: space[2],
    padding: space[4],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    color: colors.label,
    textWrap: 'pretty',
  },
  home: { padding: space[3] },
  actions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    maxWidth: '100%',
  },
  copy: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    flexGrow: 1,
    flexBasis: '16rem',
    minWidth: 0,
  },
  title: {
    margin: 0,
    fontSize: type.bodySize,
    lineHeight: type.bodyLeading,
    fontWeight: 500,
    overflowWrap: 'anywhere',
  },
  text: {
    margin: 0,
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
});

/** One thing waiting on the encrypted Home: what it is, and the way to deal with it. */
export function E2eeNoticeCard({
  title,
  text,
  actions,
  layout = 'home',
  role,
  testId,
}: {
  title: ReactNode;
  text: ReactNode;
  /** The main action first, followed by alternatives. */
  actions: ReactNode;
  layout?: 'home' | 'panel';
  role?: 'status';
  testId?: string;
}) {
  return (
    <section
      role={role}
      data-testid={testId}
      {...stylex.props(styles.card, layout === 'home' && styles.home)}
    >
      <div {...stylex.props(styles.copy)}>
        <p {...stylex.props(styles.title)}>{title}</p>
        {text && <p {...stylex.props(styles.text)}>{text}</p>}
      </div>
      {layout === 'home' ? <div {...stylex.props(styles.actions)}>{actions}</div> : actions}
    </section>
  );
}
