import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { E2eeDownloadLink } from './e2ee-download-link';

/** The quiet way out of what only the app can do. */
export function E2eeGetAppLink() {
  const { t } = useTranslation();
  return (
    <Button variant="ghost" size="small" render={<E2eeDownloadLink />}>
      {t('e2ee.browserConsent.getApp')}
    </Button>
  );
}
