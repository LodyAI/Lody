import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { dialog as dialogTokens } from '@lody/ui/dialog/dialog.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as type } from '@lody/ui/tokens/scales.stylex';
import { moveDialogStep } from '@/lib/move-dialog-step';
import { movePageStep } from '@/lib/move-page-step';
import { Dialog } from '@/ui/dialog';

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
  inDialog: { display: 'contents' },
  // Keep both decisions in reach. Scroll the details, leaving room for input focus rings.
  details: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    gridAutoRows: 'max-content',
    gap: dialogTokens.gap,
    textWrap: 'pretty',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    marginInline: `calc(-1 * ${dialogTokens.padding})`,
    paddingInline: dialogTokens.padding,
    marginBlockStart: `calc(-1 * ${space[1]})`,
    marginBlockEnd: `calc(-1 * ${space[1]})`,
    paddingBlock: space[1],
  },
  descriptionFirst: {
    marginBlockStart: `calc(${dialogTokens.headerGap} - ${dialogTokens.gap} - ${space[1]})`,
  },
  decisions: {
    flexShrink: 0,
    flexWrap: { default: 'wrap', '@media (max-width: 480px)': 'nowrap' },
    // Small links beside a main answer share its middle. A phone's stack keeps full width.
    alignItems: { default: 'center', '@media (max-width: 480px)': 'stretch' },
  },
});

/**
 * One step of an encrypted-workspace flow: what to do now, then every way on from here.
 * On a page it fills its column. With `dialog` it lives in a `Dialog.Content`, which the
 * title names, and the answers become the modal's footer.
 */
export function E2eeStep({
  title,
  text,
  children,
  pinned,
  note,
  actions,
  links,
  footer,
  dialog = false,
  typing = false,
  step,
  testId,
}: {
  title: ReactNode;
  text?: ReactNode;
  /** The picture, code, list or field this step is about. */
  children?: ReactNode;
  /** In a dialog: what the answer costs or waits for. It stays beside the answers, while
   * everything above it may scroll. */
  pinned?: ReactNode;
  note?: ReactNode;
  /** The main answers as buttons. On a page the likeliest comes first; a dialog footer
   * ends with it, so pass it last there. */
  actions?: ReactNode;
  /** Other ways on: quiet buttons (`variant="ghost" size="small"`). */
  links?: ReactNode;
  /** Account details or delayed help below the actions. */
  footer?: ReactNode;
  dialog?: boolean;
  /** The step has a field: the answers stay beside it, clear of a phone's keyboard. */
  typing?: boolean;
  /** Names the step where one replaces another in the same place, so the new one moves in. */
  step?: string;
  testId?: string;
}) {
  if (dialog)
    return (
      <div key={step} ref={moveDialogStep} data-testid={testId} {...stylex.props(styles.inDialog)}>
        <Dialog.Header>
          <Dialog.Title>{title}</Dialog.Title>
        </Dialog.Header>
        {(text || children || note) && (
          <div {...stylex.props(styles.details, !!text && styles.descriptionFirst)}>
            {text && <Dialog.Description aria-live="polite">{text}</Dialog.Description>}
            {children}
            {note && <p {...stylex.props(styles.quiet)}>{note}</p>}
          </div>
        )}
        {pinned}
        {(links || actions) && (
          <Dialog.Footer xstyle={styles.decisions}>
            {links}
            {actions}
          </Dialog.Footer>
        )}
        {footer && <p {...stylex.props(styles.quiet)}>{footer}</p>}
      </div>
    );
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
      {footer && <div {...stylex.props(styles.quiet)}>{footer}</div>}
    </section>
  );
}
