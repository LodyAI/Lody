import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { E2eeGuideSteps } from './e2ee-guide-steps';
import { E2eeStep } from './e2ee-step';

/** This phone's own browser opens the workspace, so nothing can scan: the person carries this
 * app's code over. */
export function E2eePasteInBrowserStep({
  workspaceName: workspace,
  code,
  ready,
  status,
  otherWays,
}: {
  workspaceName: string;
  code: ReactNode;
  ready: boolean;
  status?: ReactNode;
  otherWays?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <E2eeStep
      testId="e2ee-paste-in-browser"
      title={t('e2ee.openHere.browser.title')}
      links={otherWays}
    >
      {code}
      {status}
      {ready && (
        <E2eeGuideSteps
          steps={[
            {
              title: t('e2ee.openHere.browser.text', { workspace }),
              detail: t('e2ee.openHere.browser.note', { add: t('e2ee.addPhone.action') }),
            },
            {
              title: t('e2ee.openHere.guide.select', { action: t('e2ee.moveToApp.phone.enter') }),
              detail: t('e2ee.openHere.browser.paste'),
            },
          ]}
        />
      )}
    </E2eeStep>
  );
}
