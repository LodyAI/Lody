import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as type } from '@lody/ui/tokens/scales.stylex';
import { E2eeGuideSteps } from './e2ee-guide-steps';

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', gap: space[2] },
  title: {
    margin: 0,
    fontSize: type.bodySize,
    lineHeight: type.bodyLeading,
    fontWeight: 500,
    color: colors.label,
  },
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
    <div {...stylex.props(styles.root)}>
      <p {...stylex.props(styles.title)}>{t('e2ee.letIn.noCodeYet')}</p>
      <E2eeGuideSteps
        steps={[
          t('e2ee.letIn.openComputer'),
          t('e2ee.letIn.signInOpen', { email, workspace: workspaceName }),
        ]}
      />
    </div>
  );
}
