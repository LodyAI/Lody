import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';

const styles = stylex.create({
  account: {
    display: 'flex',
    alignItems: 'baseline',
    flexWrap: 'wrap',
    columnGap: space[2],
    paddingTop: space[2],
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    overflowWrap: 'anywhere',
  },
});

/** Which account this device asks as: the wrong one is why nothing appears elsewhere. */
export function E2eeSignedInAs({ email, onSwitch }: { email: string; onSwitch?: () => void }) {
  const { t } = useTranslation();
  return (
    <span {...stylex.props(styles.account)}>
      <span>{t('e2ee.step.signedInAs', { email })}</span>
      {onSwitch && (
        <Button variant="link" fontSize="inherit" onClick={onSwitch}>
          {t('e2ee.step.switchAccount')}
        </Button>
      )}
    </span>
  );
}
