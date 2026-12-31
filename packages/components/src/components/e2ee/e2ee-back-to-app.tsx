import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { E2eeStep } from './e2ee-step';

/** The app on this very phone was let in, so that is the next screen to look at. */
export function E2eeBackToApp({
  workspaces,
  onClose,
}: {
  /** What it opens now, as one text. */
  workspaces: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <E2eeStep
      dialog
      title={t('e2ee.moveToApp.back.title')}
      text={t('e2ee.moveToApp.back.text', { workspaces })}
      links={
        <Button variant="ghost" size="small" onClick={onClose}>
          {t('e2ee.recoverySetup.notNow')}
        </Button>
      }
      actions={
        <Button data-testid="e2ee-move-to-app-open" onClick={onClose} render={<a href="lody://" />}>
          {t('onboarding.summary.open')}
        </Button>
      }
    />
  );
}
