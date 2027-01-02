import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as type } from '@lody/ui/tokens/scales.stylex';
import { movePageStep } from '@/lib/move-page-step';

const NARROW = '@media (max-width: 520px)';

const styles = stylex.create({
  page: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    gap: space[6],
    textAlign: 'start',
    textWrap: 'pretty',
  },
  heading: { display: 'flex', flexDirection: 'column', gap: space[2] },
  title: {
    margin: 0,
    fontSize: 'calc(var(--ui-font-size, 14px) * 24 / 14)',
    lineHeight: 'calc(var(--ui-font-size, 14px) * 30 / 14)',
    fontWeight: 600,
    letterSpacing: type.headingTracking,
    textWrap: 'balance',
    overflowWrap: 'anywhere',
    color: colors.label,
  },
  text: {
    margin: 0,
    fontSize: type.bodySize,
    lineHeight: type.bodyLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  quiet: {
    margin: 0,
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  answers: { display: 'flex', flexDirection: 'column', gap: space[2] },
  // A phone page fills its screen, so the answers end up under the thumb.
  docked: { marginBlockStart: { default: 0, [NARROW]: 'auto' } },
  // A grid, so every main answer spans the column and stays easy to hit.
  actions: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: space[2] },
  links: { display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: space[2] },
});

/**
 * One step of an encrypted-workspace flow on a page: what to do now, then every way on
 * from here.
 */
export function E2eeStep({
  title,
  text,
  children,
  note,
  actions,
  links,
  typing = false,
  step,
  testId,
}: {
  title: ReactNode;
  text?: ReactNode;
  /** The picture, code, list or field this step is about. */
  children?: ReactNode;
  note?: ReactNode;
  /** The main answers as buttons, the likeliest first. */
  actions?: ReactNode;
  /** Other ways on: quiet buttons (`variant="ghost" size="small"`). */
  links?: ReactNode;
  /** The step has a field: the answers stay beside it, clear of a phone's keyboard. */
  typing?: boolean;
  /** Names the step where one replaces another in the same place, so the new one moves in. */
  step?: string;
  testId?: string;
}) {
  return (
    <section
      key={step}
      ref={step === undefined ? undefined : movePageStep}
      data-testid={testId}
      {...stylex.props(styles.page)}
    >
      <header {...stylex.props(styles.heading)}>
        <h1 {...stylex.props(styles.title)}>{title}</h1>
        {text && <p {...stylex.props(styles.text)}>{text}</p>}
      </header>
      {children}
      {note && <p {...stylex.props(styles.quiet)}>{note}</p>}
      {(actions || links) && (
        <div {...stylex.props(styles.answers, !typing && styles.docked)}>
          {actions && <div {...stylex.props(styles.actions)}>{actions}</div>}
          {links && <div {...stylex.props(styles.links)}>{links}</div>}
        </div>
      )}
    </section>
  );
}
