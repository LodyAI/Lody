import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { E2eeStep } from './e2ee-step';

/** Allowed too late, or for a request that ended elsewhere: only a new code goes on. */
export function E2eeRequestOver({
  title,
  reason,
  againLabel,
  againTestId = 'e2ee-let-in-again',
  onAgain,
  onClose,
}: {
  title?: string;
  reason: string;
  againLabel?: string;
  againTestId?: string;
  onAgain: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <E2eeStep
      dialog
      title={title ?? t('e2ee.letIn.over.title')}
      text={reason}
      links={
        <Button variant="ghost" size="small" onClick={onClose}>
          {t('common.close')}
        </Button>
      }
      actions={
        <Button data-testid={againTestId} onClick={onAgain}>
          {againLabel ?? t('e2ee.letIn.over.again')}
        </Button>
      }
    />
  );
}
