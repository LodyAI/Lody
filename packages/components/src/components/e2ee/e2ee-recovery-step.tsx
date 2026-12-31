import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { control, space } from '@lody/ui/tokens/scales.stylex';
import { E2eeNamedButton } from './e2ee-named-button';
import { E2eeOtherWays, type E2eeOtherWay } from './e2ee-other-ways';
import { E2eeStep } from './e2ee-step';
import { E2eeSwitchLabel } from './e2ee-switch-label';

const styles = stylex.create({
  copy: { display: 'block', textWrap: 'balance' },
  primary: { marginBlockStart: space[2] },
  pageAction: {
    minHeight: {
      default: control.large,
      '@media (max-width: 520px)': `calc(${control.large} + ${space[2]})`,
    },
  },
  alternative: {
    marginInlineEnd: { default: 'auto', '@media (max-width: 480px)': 0 },
  },
  choice: { display: 'grid', minWidth: 0, maxWidth: '100%' },
  slot: { gridArea: '1 / 1' },
  inactive: { visibility: 'hidden' },
  back: { justifySelf: { default: 'start', '@media (max-width: 480px)': 'stretch' } },
});

// Continuing from the review must not leave Enter on the replacement action.
const focusHeading = (node: HTMLElement | null) => node?.focus();

/** What every screen of one recovery setup shares. */
export type E2eeRecoveryFrame = {
  dialog: boolean;
  busy: boolean;
  focusTitle?: boolean;
  /** What the host does by itself right now, already translated. */
  working?: string;
  onSkip: () => void;
};

/** Changing methods never starts a system prompt. Not now stays available during setup. */
export function E2eeRecoveryStep({
  dialog,
  busy,
  working,
  onSkip,
  title,
  confirmation,
  focusTitle,
  text,
  note,
  children,
  action,
  others = [],
  typing,
}: E2eeRecoveryFrame & {
  title: string;
  confirmation?: { title: string; onBack?: () => void };
  text?: string;
  note?: ReactNode;
  children?: ReactNode;
  typing?: boolean;
  /** `form` submits that form instead. */
  action?: { label: ReactNode; icon?: ReactNode } & ({ onPress: () => void } | { form: string });
  others?: readonly E2eeOtherWay[];
}) {
  const { t } = useTranslation();
  const confirming = !!confirmation?.onBack;
  const methods = (
    <E2eeOtherWays
      ways={others}
      label={t('e2ee.recoverySetup.instead.methods')}
      align={dialog ? 'start' : 'center'}
      xstyle={[
        !dialog && styles.pageAction,
        dialog && !confirmation && styles.alternative,
        confirmation && styles.slot,
        confirming && styles.inactive,
      ]}
      disabled={busy || confirming}
    />
  );
  const switchMethod = confirmation ? (
    <div {...stylex.props(styles.choice, dialog && styles.alternative)}>
      {methods}
      <Button
        variant="ghost"
        size="medium"
        xstyle={[
          styles.slot,
          dialog ? styles.back : styles.pageAction,
          !confirming && styles.inactive,
        ]}
        disabled={busy || !confirming}
        onClick={confirmation.onBack}
      >
        {t('common.back')}
      </Button>
    </div>
  ) : (
    methods
  );
  const skip = (
    <Button
      variant={dialog ? 'secondary' : 'ghost'}
      size="medium"
      xstyle={!dialog && styles.pageAction}
      data-testid="e2ee-recovery-setup-skip"
      onClick={onSkip}
    >
      {t('e2ee.recoverySetup.notNow')}
    </Button>
  );
  return (
    <E2eeStep
      dialog={dialog}
      testId="e2ee-recovery-setup"
      // Review and confirmation stay in place: only their words change.
      step={title}
      title={
        focusTitle && !typing ? (
          <span
            key={confirmation?.onBack ? confirmation.title : title}
            ref={focusHeading}
            tabIndex={-1}
          >
            {confirmation ? (
              <E2eeSwitchLabel active={confirming} initial={title} alternate={confirmation.title} />
            ) : (
              title
            )}
          </span>
        ) : (
          title
        )
      }
      // One screen replaces another in place, so what happened is announced.
      text={
        text && (
          <span aria-live={dialog ? undefined : 'polite'} {...stylex.props(styles.copy)}>
            {text}
          </span>
        )
      }
      note={note}
      typing={typing}
      actions={
        action && (
          <E2eeNamedButton
            size={dialog ? 'medium' : 'large'}
            xstyle={!dialog && [styles.primary, styles.pageAction]}
            data-testid="e2ee-recovery-setup-continue"
            disabled={busy}
            focusableWhenDisabled
            aria-busy={busy || undefined}
            type={'form' in action ? 'submit' : 'button'}
            form={'form' in action ? action.form : undefined}
            onClick={
              'onPress' in action
                ? (event) => {
                    // Review and confirmation share one button. A double-click is one decision.
                    if (confirming && event.detail > 1) return;
                    action.onPress();
                  }
                : undefined
            }
          >
            {busy ? <Spinner size="small" label={null} /> : action.icon}
            {working ?? action.label}
          </E2eeNamedButton>
        )
      }
      links={
        <>
          {switchMethod}
          {skip}
        </>
      }
    >
      {children && <div {...stylex.props(styles.copy)}>{children}</div>}
    </E2eeStep>
  );
}
