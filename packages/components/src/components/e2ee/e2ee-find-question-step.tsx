import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { E2eeGuideSteps } from './e2ee-guide-steps';
import { E2eeStep } from './e2ee-step';

/** Where the question went on the other device, for when nobody there sees it. */
export function E2eeFindQuestionStep({
  deviceName,
  email,
  onStartAgain,
  onSwitchAccount,
}: {
  /** What this device calls itself there. */
  deviceName: string;
  email: string;
  onStartAgain: () => void;
  onSwitchAccount?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <E2eeStep
      testId="e2ee-find-question"
      title={t('e2ee.openHere.guide.title.computer')}
      actions={
        <Button size="large" data-testid="e2ee-start-again" onClick={onStartAgain}>
          {t('e2ee.openHere.startAgain')}
        </Button>
      }
      links={
        onSwitchAccount && (
          <Button variant="ghost" size="small" onClick={onSwitchAccount}>
            {t('e2ee.team.switchAccount')}
          </Button>
        )
      }
    >
      <E2eeGuideSteps
        steps={[
          t('e2ee.openHere.question.look', { device: deviceName }),
          t('e2ee.openHere.question.settings', { email }),
          t('e2ee.openHere.question.last'),
        ]}
      />
    </E2eeStep>
  );
}
