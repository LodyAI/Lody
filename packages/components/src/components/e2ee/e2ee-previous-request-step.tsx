import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { useNameList } from '@/hooks/use-name-list';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { E2eeStep } from './e2ee-step';

/** Another request of this device is still open. Someone may be answering it right now, so
 * only the person ends it. */
export function E2eePreviousRequestStep({
  request,
  workspaceName: workspace,
  problem,
  otherWays,
  onEnd,
}: {
  request: { expiresAt: number; workspaces: readonly { name: string }[] };
  /** What this device cannot ask for until then. */
  workspaceName: string;
  problem?: ReactNode;
  otherWays?: ReactNode;
  onEnd: () => void;
}) {
  const { t, i18n } = useTranslation();
  const listed = useNameList();
  /** The person wants to start over and still has to end this one. */
  const [confirming, setConfirming] = useState(false);
  const time = new Intl.DateTimeFormat(toIntlLocaleOrEn(i18n?.language), {
    timeStyle: 'short',
  }).format(new Date(request.expiresAt));
  return (
    <E2eeStep
      testId="e2ee-previous-request"
      title={t('e2ee.auto.previous.title')}
      text={t('e2ee.auto.previous.help', {
        names: listed(request.workspaces),
        time,
        workspace,
      })}
      note={confirming && t('e2ee.auto.previous.confirm')}
      actions={
        confirming ? (
          <Button size="large" onClick={onEnd}>
            {t('e2ee.auto.previous.endAndRestart')}
          </Button>
        ) : (
          <Button size="large" onClick={() => setConfirming(true)}>
            {t('e2ee.auto.previous.review')}
          </Button>
        )
      }
      links={
        confirming ? (
          <Button variant="ghost" size="small" onClick={() => setConfirming(false)}>
            {t('e2ee.auto.previous.keep')}
          </Button>
        ) : (
          otherWays
        )
      }
    >
      {problem}
    </E2eeStep>
  );
}
