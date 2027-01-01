import { useTranslation } from 'react-i18next';
import { E2eeStep } from './e2ee-step';
import { E2eeWaitingLine } from './e2ee-waiting-line';

/** Right after Allow, while this device signs and sends the keys. */
export function E2eeSendingKeys() {
  const { t } = useTranslation();
  return (
    <E2eeStep dialog title={t('e2ee.letIn.sending')}>
      <E2eeWaitingLine>{t('e2ee.letIn.sendingTime')}</E2eeWaitingLine>
    </E2eeStep>
  );
}
