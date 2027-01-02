import { useTranslation } from 'react-i18next';
import { E2eePasswordField } from '../../e2ee/e2ee-password-field';

export function RecoveryNewPasswordFields({
  password,
  confirmPassword,
  setPassword,
  setConfirmPassword,
  busy,
  replacesCurrent = false,
}: {
  password: string;
  confirmPassword: string;
  setPassword: (value: string) => void;
  setConfirmPassword: (value: string) => void;
  busy: boolean;
  /** The account already has a recovery password, which this one replaces. */
  replacesCurrent?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      <E2eePasswordField
        label={t(
          replacesCurrent ? 'e2ee.recovery.passwordNewLabel' : 'e2ee.recovery.passwordLabel'
        )}
        hint={t('e2ee.recoverySetup.password.requirement')}
        autoComplete="new-password"
        data-testid="e2ee-recovery-new-password"
        disabled={busy}
        value={password}
        onChange={(event) => setPassword(event.target.value)}
      />
      <E2eePasswordField
        label={t('e2ee.recovery.passwordConfirmLabel')}
        hint={t('e2ee.recoverySetup.password.note')}
        problem={
          confirmPassword && password !== confirmPassword
            ? t('e2ee.recovery.passwordMismatch')
            : undefined
        }
        autoComplete="new-password"
        data-testid="e2ee-recovery-confirm-password"
        disabled={busy}
        value={confirmPassword}
        onChange={(event) => setConfirmPassword(event.target.value)}
      />
    </>
  );
}
