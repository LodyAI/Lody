import * as stylex from '@stylexjs/stylex';
import { Monitor, Smartphone } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Card } from '@lody/ui/card';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useE2eeDeviceRequests } from './e2ee-device-requests';
import { E2eeWaitingRequestsCallout } from './e2ee-waiting-requests-callout';

const styles = stylex.create({
  card: { display: 'flex', flexDirection: 'column', gap: space[3] },
  // A quiet row title, not a card heading: adding a device is an occasional
  // action beneath the device list, so it should not compete with that list.
  cardTitle: { margin: 0, fontSize: text.bodySize, lineHeight: text.bodyLeading, fontWeight: 500 },
  actions: { display: 'flex', flexWrap: 'wrap', gap: space[2] },
});

/** The Add device card in the encryption settings, below the device list. A new device
 * usually needs no visit here: it signs in, and this one asks about it by itself. */
export function E2eeAddDeviceCard() {
  const { t } = useTranslation();
  const requests = useE2eeDeviceRequests();
  // A host that cannot let a device in has nothing to add here.
  if (!requests?.addPhone && !requests?.addComputer) return null;
  return (
    <Card.Root data-testid="e2ee-add-device">
      <div {...stylex.props(styles.card)}>
        <p {...stylex.props(styles.cardTitle)}>{t('e2ee.addDevice.title')}</p>
        <E2eeWaitingRequestsCallout />
        <div {...stylex.props(styles.actions)}>
          {requests.addPhone && (
            <Button
              variant="secondary"
              size="small"
              data-testid="e2ee-add-phone"
              onClick={requests.addPhone}
            >
              <Smartphone size={16} aria-hidden="true" />
              {t('e2ee.addPhone.action')}
            </Button>
          )}
          {requests.addComputer && (
            <Button
              variant="secondary"
              size="small"
              data-testid="e2ee-add-computer"
              onClick={requests.addComputer}
            >
              <Monitor size={16} aria-hidden="true" />
              {t('e2ee.setup.addComputer')}
            </Button>
          )}
        </div>
      </div>
    </Card.Root>
  );
}
