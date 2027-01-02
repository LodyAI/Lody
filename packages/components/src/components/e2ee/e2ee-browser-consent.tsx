import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { E2eeGetAppLink } from './e2ee-get-app-link';
import { E2eeStep } from './e2ee-step';

/** A browser becomes a device that opens the workspace until it is removed, so it asks
 * first whether it is the person's own. */
export function E2eeBrowserConsent({
  workspaceName,
  onConfirm,
  onGetApp,
}: {
  workspaceName: string;
  onConfirm: () => void;
  /** Leads back to a page that already offers the app. */
  onGetApp?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <E2eeStep
      testId="e2ee-browser-consent"
      title={t('e2ee.browserConsent.title')}
      text={t('e2ee.browserConsent.text', { workspace: workspaceName })}
      note={t('e2ee.browserConsent.note')}
      actions={
        <Button size="large" data-testid="e2ee-browser-consent-confirm" onClick={onConfirm}>
          {t('e2ee.browserConsent.confirm')}
        </Button>
      }
      links={
        onGetApp ? (
          <Button variant="ghost" size="small" onClick={onGetApp}>
            {t('e2ee.browserConsent.getApp')}
          </Button>
        ) : (
          <E2eeGetAppLink />
        )
      }
    />
  );
}
