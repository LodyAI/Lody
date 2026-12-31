import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { FeedbackTriageCopy } from './copy';

const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';

const fanOut = stylex.keyframes({ from: { opacity: 0, transform: 'translate(0, 0)' } });
const settle = stylex.keyframes({ from: { opacity: 0, translate: '0 8px' } });

const styles = stylex.create({
  root: {
    boxSizing: 'border-box',
    height: '100%',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: space[6],
  },
  // The deck's own outline, with nobody left in it.
  deck: { position: 'relative', width: '100%', maxWidth: '440px', paddingTop: '28px' },
  outline: {
    position: 'absolute',
    inset: 0,
    top: '28px',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1.5px',
    borderStyle: 'dashed',
    borderColor: `color-mix(in oklab, transparent, ${colors.label} 16%)`,
    backgroundColor: colors.background,
    animationName: { default: fanOut, [REDUCED_MOTION]: 'none' },
    animationDuration: '520ms',
    animationTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
  },
  outlineBack: { transform: 'translate(20px, -28px)', opacity: 0.45 },
  outlineMiddle: { transform: 'translate(10px, -14px)', opacity: 0.7 },
  content: {
    position: 'relative',
    boxSizing: 'border-box',
    minHeight: '260px',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    padding: space[8],
    textAlign: 'center',
    animationName: { default: settle, [REDUCED_MOTION]: 'none' },
    animationDuration: '520ms',
    animationTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
  },
  title: {
    margin: 0,
    fontSize: 'calc(var(--ui-font-size, 14px) * 22 / 14)',
    lineHeight: 1.3,
    fontWeight: 600,
    letterSpacing: '-0.02em',
    textWrap: 'balance',
    color: colors.label,
  },
  tally: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  actions: {
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: space[2],
    paddingTop: space[4],
  },
});

export function TriageEmptyDeck({
  copy,
  kind,
  dispatched,
  skipped,
  intakePending,
  onClearFilters,
  onIntake,
  onReviewSkipped,
}: {
  copy: FeedbackTriageCopy;
  /** Why nothing is here: the deck is done, a filter hides it, or a list has no rows. */
  kind: 'reviewed' | 'filtered' | 'list';
  dispatched: number;
  skipped: number;
  intakePending: boolean;
  onClearFilters: () => void;
  onIntake: () => void;
  onReviewSkipped: () => void;
}) {
  const title =
    kind === 'filtered'
      ? copy.status.emptyFiltered
      : kind === 'list'
        ? copy.status.emptyList
        : copy.status.emptyDeck;

  return (
    <div {...stylex.props(styles.root)}>
      <div {...stylex.props(styles.deck)}>
        <span aria-hidden="true" {...stylex.props(styles.outline, styles.outlineBack)} />
        <span aria-hidden="true" {...stylex.props(styles.outline, styles.outlineMiddle)} />
        <span aria-hidden="true" {...stylex.props(styles.outline)} />
        <div {...stylex.props(styles.content)}>
          <h2 {...stylex.props(styles.title)}>{title}</h2>
          {kind === 'reviewed' && dispatched + skipped > 0 ? (
            <p {...stylex.props(styles.tally)}>{copy.status.tally(dispatched, skipped)}</p>
          ) : null}
          {kind === 'filtered' ? (
            <div {...stylex.props(styles.actions)}>
              <Button variant="secondary" onClick={onClearFilters}>
                {copy.filter.clear}
              </Button>
            </div>
          ) : null}
          {kind === 'reviewed' ? (
            <div {...stylex.props(styles.actions)}>
              <Button variant="primary" disabled={intakePending} onClick={onIntake}>
                {intakePending ? copy.actions.syncing : copy.actions.syncCards}
              </Button>
              {skipped > 0 ? (
                <Button variant="secondary" onClick={onReviewSkipped}>
                  {copy.actions.reviewSkipped(skipped)}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
