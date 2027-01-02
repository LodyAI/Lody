import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { corner, radius, space } from '@lody/ui/tokens/scales.stylex';
import { Accordion } from '@lody/ui/accordion';
import { Button } from '@lody/ui/button';
import { getDownloadPageUrl } from '@/lib/lody-urls';
import { LedgerQrCode } from '../pages/e2ee-ledger-verification';
import { E2eeGuideSteps } from './e2ee-guide-steps';
import { E2eeOtherWays } from './e2ee-other-ways';
import { E2eeStep } from './e2ee-step';

const QR_SIZE = 120;
const NARROW = '@media (max-width: 430px)';

const styles = stylex.create({
  install: {
    display: 'grid',
    gridTemplateColumns: { default: 'auto minmax(0, 1fr)', [NARROW]: 'minmax(0, 1fr)' },
    alignItems: 'center',
    gap: space[4],
  },
  // Scanners need dark modules on a light field in every theme.
  tile: {
    justifySelf: 'center',
    padding: space[2],
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: '#ffffff',
    color: '#000000',
    lineHeight: 0,
  },
  // The row itself keeps one line and would cut the question off on a narrow phone.
  help: { display: 'block', whiteSpace: 'normal' },
});

/** Gets Lody onto the phone. Its code is small, without the Lody mark and without a text to
 * type, so nobody takes it for the pairing code that follows. */
export function E2eeInstallLodyStep({
  email,
  onPasteFromApp,
  onHasLody,
}: {
  email: string;
  onPasteFromApp?: () => void;
  onHasLody: () => void;
}) {
  const { t, i18n } = useTranslation();
  return (
    <E2eeStep
      dialog
      title={t('e2ee.addPhone.install.title')}
      links={
        onPasteFromApp && (
          <E2eeOtherWays
            ways={[
              {
                label: t('e2ee.moveToApp.phone.enter'),
                testId: 'e2ee-paste-from-app',
                onPress: onPasteFromApp,
              },
            ]}
          />
        )
      }
      actions={
        <Button variant="secondary" data-testid="e2ee-add-phone-has-lody" onClick={onHasLody}>
          {t('e2ee.addPhone.install.has')}
        </Button>
      }
    >
      <div {...stylex.props(styles.install)}>
        <div {...stylex.props(styles.tile)}>
          <LedgerQrCode
            payload={getDownloadPageUrl(i18n?.resolvedLanguage)}
            size={QR_SIZE}
            label={t('e2ee.addPhone.install.qrLabel')}
          />
        </div>
        <E2eeGuideSteps
          steps={[t('e2ee.addPhone.install.text'), t('e2ee.addPhone.install.signIn', { email })]}
        />
      </div>
      <Accordion.Root>
        <Accordion.Item>
          <Accordion.Trigger>
            <span {...stylex.props(styles.help)}>{t('e2ee.addPhone.install.help')}</span>
          </Accordion.Trigger>
          <Accordion.Panel>{t('e2ee.addPhone.install.note')}</Accordion.Panel>
        </Accordion.Item>
      </Accordion.Root>
    </E2eeStep>
  );
}
