import { useTranslation } from 'react-i18next';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { E2eeRecoveryStep, type E2eeRecoveryFrame } from './e2ee-recovery-step';

/** Recovery that only Settings can take further. */
export function E2eeRecoverySettingsStep({ text, ...frame }: E2eeRecoveryFrame & { text: string }) {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  return (
    <E2eeRecoveryStep
      {...frame}
      title={t('e2ee.recoverySetup.unfinished.title')}
      text={text}
      action={{
        label: t('e2ee.recoverySetup.unfinished.openSettings'),
        onPress: () => {
          frame.onSkip();
          openSettings('encryption', { encryptionSection: 'recovery' });
        },
      }}
    />
  );
}
