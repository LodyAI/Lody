import type { ReactNode } from 'react';
import { ScanLine } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { E2eeStep } from './e2ee-step';

/** Someone pressed “Don’t allow” on the other device. If that was a slip, that device waits
 * for a new code: the phone scans it there, the computer shows one here. */
export function E2eeNotLetInStep({
  form,
  code,
  status,
  onScan,
  onStartAgain,
  onStuck,
}: {
  form: 'phone' | 'computer';
  /** This computer's new code. */
  code?: ReactNode;
  status?: ReactNode;
  onScan: () => void;
  onStartAgain: () => void;
  onStuck: () => void;
}) {
  const { t } = useTranslation();
  const phone = form === 'phone';
  return (
    <E2eeStep
      testId="e2ee-not-let-in"
      title={t(`e2ee.openHere.declined.title.${form}`)}
      text={t(`e2ee.openHere.declined.text.${form}`, { action: t('e2ee.letIn.refused.again') })}
      actions={
        phone && (
          <Button size="large" data-testid="e2ee-scan-join" onClick={onScan}>
            <ScanLine size={16} aria-hidden="true" />
            {t('e2ee.openHere.declined.scan')}
          </Button>
        )
      }
      links={
        phone ? (
          <Button
            variant="ghost"
            size="medium"
            data-testid="e2ee-start-again"
            onClick={onStartAgain}
          >
            {t('e2ee.openHere.startAgain')}
          </Button>
        ) : (
          <Button variant="ghost" size="medium" onClick={onStuck}>
            {t('e2ee.openHere.nothingThere')}
          </Button>
        )
      }
    >
      {code}
      {status}
    </E2eeStep>
  );
}
