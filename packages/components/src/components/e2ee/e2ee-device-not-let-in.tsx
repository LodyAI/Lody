import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { E2eeStep } from './e2ee-step';

/** After a refusal. Lody cannot sign that device out, so this says what it can still do. */
export function E2eeDeviceNotLetIn({
  email,
  onAgain,
  onClose,
}: {
  email: string;
  /** It was the person after all: the matching question, for a new request. */
  onAgain: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <E2eeStep
      dialog
      title={t('e2ee.letIn.refused.title')}
      text={t('e2ee.letIn.refused.text', { email })}
      note={t('e2ee.letIn.refused.note')}
      links={
        <Button variant="ghost" size="small" data-testid="e2ee-let-in-again" onClick={onAgain}>
          {t('e2ee.letIn.refused.again')}
        </Button>
      }
      actions={
        <Button data-testid="e2ee-let-in-close" onClick={onClose}>
          {t('common.close')}
        </Button>
      }
    />
  );
}
