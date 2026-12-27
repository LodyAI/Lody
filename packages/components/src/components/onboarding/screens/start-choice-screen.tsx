import * as stylex from '@stylexjs/stylex';
import { HardDrive, LogIn, Smartphone } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { OnboardingBackButton, OnboardingShell } from '../onboarding-shell';
import { onboardingSurface as surface } from './surface';

const styles = stylex.create({
  panel: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    paddingInline: space[6],
    paddingBlock: space[4],
  },
  row: { display: 'flex', alignItems: 'flex-start', gap: space[3] },
  icon: { display: 'inline-flex', flexShrink: 0, marginTop: '2px', color: colors.secondaryLabel },
  note: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    textWrap: 'pretty',
    color: colors.secondaryLabel,
  },
});

/** Before any account exists. Nothing here contacts a server; signing in does. */
export function StartChoiceScreen({
  onBack,
  onSignIn,
  onUseLocally,
}: {
  onBack: () => void;
  onSignIn: () => void;
  onUseLocally: () => void;
}) {
  const { t } = useTranslation();
  return (
    <OnboardingShell
      stepKey="login"
      title={t('onboarding.start.title')}
      description={t('onboarding.start.description')}
      secondaryAction={<OnboardingBackButton onClick={onBack} />}
      primaryAction={
        <>
          <Button size="large" variant="ghost" onClick={onSignIn}>
            <LogIn {...stylex.props(surface.icon16)} />
            {t('onboarding.start.signIn')}
          </Button>
          <Button size="large" onClick={onUseLocally}>
            {t('onboarding.start.useLocally')}
          </Button>
        </>
      }
    >
      <div {...stylex.props(surface.card, styles.panel)}>
        <div {...stylex.props(styles.row)}>
          <span {...stylex.props(styles.icon)}>
            <HardDrive size={18} aria-hidden="true" />
          </span>
          <p {...stylex.props(styles.note)}>{t('onboarding.start.localNote')}</p>
        </div>
        <div {...stylex.props(styles.row)}>
          <span {...stylex.props(styles.icon)}>
            <Smartphone size={18} aria-hidden="true" />
          </span>
          <p {...stylex.props(styles.note)}>{t('onboarding.start.accountNote')}</p>
        </div>
      </div>
    </OnboardingShell>
  );
}
