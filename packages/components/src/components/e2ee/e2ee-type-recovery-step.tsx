import * as stylex from '@stylexjs/stylex';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Spinner } from '@lody/ui/spinner';
import { control, space } from '@lody/ui/tokens/scales.stylex';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { validRecoveryPasswordInput } from '../settings/e2ee/recovery-password';
import { E2eeNamedButton } from './e2ee-named-button';
import { E2eePasswordField } from './e2ee-password-field';
import { E2eeStep } from './e2ee-step';

const styles = stylex.create({
  action: { minHeight: `calc(${control.large} + ${space[2]})` },
});

/** Opens this device with the recovery password the person chose earlier. */
export function E2eeTypeRecoveryStep({
  workspaceName: workspace,
  busy,
  error,
  onPassword,
  otherLabel,
  onOther,
}: {
  workspaceName: string;
  busy: boolean;
  /** What the host answered about the last one, as a locale key. */
  error: string | null;
  onPassword: (password: string) => void;
  otherLabel: string;
  onOther: () => void;
}) {
  const { t } = useTranslation();
  const form = useId();
  const handheld = useIsHandheldScanner();
  const [password, setPassword] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const valid = validRecoveryPasswordInput(password);
  // The answer is about the password that was sent, so the next key takes it away.
  const problem = submitted && (valid ? error : 'e2ee.away.typed.invalid');
  return (
    <E2eeStep
      testId="e2ee-lost-all"
      typing
      title={t('e2ee.restore.password.title', { workspace })}
      actions={
        <E2eeNamedButton
          size="large"
          xstyle={handheld && styles.action}
          type="submit"
          form={form}
          data-testid="e2ee-lost-all-submit"
          disabled={busy || password === ''}
          aria-busy={busy || undefined}
        >
          {busy && <Spinner size="small" label={null} />}
          {t('e2ee.team.openWorkspace', { workspace })}
        </E2eeNamedButton>
      }
      links={
        <E2eeNamedButton
          variant="ghost"
          size="medium"
          xstyle={handheld && styles.action}
          disabled={busy}
          onClick={onOther}
        >
          {otherLabel}
        </E2eeNamedButton>
      }
    >
      <form
        id={form}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          setSubmitted(true);
          if (valid && !busy) onPassword(password);
        }}
      >
        <E2eePasswordField
          data-testid="e2ee-lost-all-password"
          label={t('e2ee.recovery.passwordLabel')}
          hint={t('e2ee.away.typed.text')}
          autoComplete="current-password"
          autoFocus={!handheld}
          readOnly={busy}
          value={password}
          onChange={(event) => {
            setPassword(event.target.value);
            setSubmitted(false);
          }}
          problem={problem ? t(problem) : undefined}
        />
      </form>
    </E2eeStep>
  );
}
