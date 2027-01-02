import * as stylex from '@stylexjs/stylex';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { space } from '@lody/ui/tokens/scales.stylex';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { validRecoveryPasswordInput } from '../settings/e2ee/recovery-password';
import { E2eePasswordField } from './e2ee-password-field';
import { E2eeRecoveryStep, type E2eeRecoveryFrame } from './e2ee-recovery-step';

const styles = stylex.create({
  form: { display: 'flex', flexDirection: 'column', gap: space[4] },
});

/** Asks for the recovery password: a new one twice, the one in use once. */
export function E2eeRecoveryPasswordStep({
  isNew,
  title,
  text,
  submitLabel,
  wrong,
  others,
  onPassword,
  ...frame
}: E2eeRecoveryFrame & {
  isNew: boolean;
  title: string;
  text: string;
  submitLabel: string;
  /** The last password did not open the recovery. */
  wrong: boolean;
  others: readonly { label: string; onPress: () => void }[];
  onPassword: (password: string) => void;
}) {
  const { t } = useTranslation();
  const form = useId();
  const autoFocus = !useIsHandheldScanner();
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [submitted, setSubmitted] = useState(
    // Refused after a retry from another screen, so nothing was typed here yet.
    wrong ? '' : undefined
  );
  const short = !validRecoveryPasswordInput(password);
  const different = isNew && password !== again;
  // The answer is about the password that was sent, so the next key takes it away. One this
  // short was never a recovery password.
  const refused = password === submitted && (short || (wrong && !frame.busy));
  const problem = isNew
    ? submitted !== undefined && short && t('e2ee.recoverySetup.password.requirement')
    : refused && t('e2ee.away.typed.wrong');
  const mismatch = submitted !== undefined && !short && different;
  return (
    <E2eeRecoveryStep
      {...frame}
      title={title}
      text={text}
      action={{ label: submitLabel, form }}
      others={others}
      typing
      focusesField={autoFocus}
    >
      <form
        id={form}
        noValidate
        {...stylex.props(styles.form)}
        onSubmit={(event) => {
          event.preventDefault();
          if (frame.busy) return;
          setSubmitted(password);
          if (!short && !different) onPassword(password);
        }}
      >
        <E2eePasswordField
          data-testid="e2ee-recovery-setup-password"
          label={t('e2ee.recovery.passwordLabel')}
          hint={isNew ? t('e2ee.recoverySetup.password.requirement') : undefined}
          autoComplete={isNew ? 'new-password' : 'current-password'}
          autoFocus={autoFocus}
          readOnly={frame.busy}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          problem={problem || undefined}
        />
        {isNew && (
          <E2eePasswordField
            data-testid="e2ee-recovery-setup-password-again"
            label={t('e2ee.recovery.passwordConfirmLabel')}
            hint={t('e2ee.recoverySetup.password.note')}
            autoComplete="new-password"
            readOnly={frame.busy}
            value={again}
            onChange={(event) => setAgain(event.target.value)}
            problem={mismatch ? t('e2ee.recovery.passwordMismatch') : undefined}
          />
        )}
      </form>
    </E2eeRecoveryStep>
  );
}
