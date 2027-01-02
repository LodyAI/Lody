import { useTranslation } from 'react-i18next';
import { E2eeStep } from './e2ee-step';
import { E2eeWaitingLine } from './e2ee-waiting-line';

/** This device has no network, so nothing it waits for can arrive. */
export function E2eeOfflineStep({ form }: { form: 'phone' | 'computer' }) {
  const { t } = useTranslation();
  return (
    <E2eeStep
      testId="e2ee-offline"
      title={t(`e2ee.openHere.offline.title.${form}`)}
      text={t('e2ee.openHere.offline.text')}
    >
      <E2eeWaitingLine>{t('e2ee.openHere.offline.waiting')}</E2eeWaitingLine>
    </E2eeStep>
  );
}
