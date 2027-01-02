import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Accordion } from '@lody/ui/accordion';
import { space } from '@lody/ui/tokens/scales.stylex';
import { E2eeGuideSteps } from './e2ee-guide-steps';

const styles = stylex.create({
  steps: { paddingBlock: space[2] },
});

/** How the code to scan or type gets onto the new computer's screen. */
export function E2eeNewComputerGuide({
  email,
  workspaceName,
}: {
  email: string;
  workspaceName: string;
}) {
  const { t } = useTranslation();
  return (
    <Accordion.Root>
      <Accordion.Item>
        <Accordion.Trigger>{t('e2ee.letIn.noCodeYet')}</Accordion.Trigger>
        <Accordion.Panel>
          <div {...stylex.props(styles.steps)}>
            <E2eeGuideSteps
              steps={[
                t('e2ee.letIn.openComputer'),
                t('e2ee.letIn.signInOpen', { email, workspace: workspaceName }),
              ]}
            />
          </div>
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion.Root>
  );
}
