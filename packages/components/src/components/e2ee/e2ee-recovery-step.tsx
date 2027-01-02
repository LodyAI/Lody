import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { control, space } from '@lody/ui/tokens/scales.stylex';
import { E2eeNamedButton } from './e2ee-named-button';
import { E2eeOtherWays, type E2eeOtherWay } from './e2ee-other-ways';
import { E2eeStep } from './e2ee-step';

const styles = stylex.create({
  copy: { display: 'block', textWrap: 'balance' },
  pageAction: {
    minHeight: {
      default: control.large,
      '@media (max-width: 520px)': `calc(${control.large} + ${space[2]})`,
    },
  },
});

// The button just pressed is gone, so the new title takes the focus and is read out.
const focusHeading = (node: HTMLElement | null) => node?.focus();

/** What every screen of one recovery setup shares. */
export type E2eeRecoveryFrame = {
  busy: boolean;
  /** What the host does by itself right now, already translated. */
  working?: string;
  onSkip: () => void;
};

/** Changing methods never starts a system prompt. Not now stays available during setup. */
export function E2eeRecoveryStep({
  busy,
  working,
  onSkip,
  title,
  text,
  note,
  children,
  action,
  others = [],
  typing,
  focusesField,
}: E2eeRecoveryFrame & {
  title: string;
  text?: string;
  note?: ReactNode;
  children?: ReactNode;
  typing?: boolean;
  /** A field takes the focus instead of the title. */
  focusesField?: boolean;
  /** `form` submits that form instead. */
  action?: { label: string; icon?: ReactNode } & ({ onPress: () => void } | { form: string });
  others?: readonly E2eeOtherWay[];
}) {
  const { t } = useTranslation();
  const skip = (
    <Button
      variant="ghost"
      size="medium"
      xstyle={styles.pageAction}
      data-testid="e2ee-recovery-setup-skip"
      onClick={onSkip}
    >
      {t('e2ee.recoverySetup.notNow')}
    </Button>
  );
  return (
    <E2eeStep
      testId="e2ee-recovery-setup"
      step={title}
      title={
        focusesField ? (
          title
        ) : (
          <span key={title} ref={focusHeading} tabIndex={-1}>
            {title}
          </span>
        )
      }
      // One screen replaces another in place, so what happened is announced.
      text={
        text && (
          <span aria-live="polite" {...stylex.props(styles.copy)}>
            {text}
          </span>
        )
      }
      note={note}
      typing={typing}
      actions={
        action && (
          <E2eeNamedButton
            size="large"
            xstyle={styles.pageAction}
            data-testid="e2ee-recovery-setup-continue"
            disabled={busy}
            focusableWhenDisabled
            aria-busy={busy || undefined}
            type={'form' in action ? 'submit' : 'button'}
            form={'form' in action ? action.form : undefined}
            onClick={'onPress' in action ? action.onPress : undefined}
          >
            {busy ? <Spinner size="small" label={null} /> : action.icon}
            {working ?? action.label}
          </E2eeNamedButton>
        )
      }
      links={
        <>
          <E2eeOtherWays
            ways={others}
            label={t('e2ee.recoverySetup.instead.methods')}
            xstyle={styles.pageAction}
            disabled={busy}
          />
          {skip}
        </>
      }
    >
      {children && <div {...stylex.props(styles.copy)}>{children}</div>}
    </E2eeStep>
  );
}
