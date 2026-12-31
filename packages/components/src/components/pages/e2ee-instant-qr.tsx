import * as stylex from '@stylexjs/stylex';
import { Monitor, Smartphone } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Card } from '@lody/ui/card';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useE2eeDeviceRequests } from './e2ee-device-requests';

const styles = stylex.create({
  card: { display: 'flex', flexDirection: 'column', gap: space[3] },
  // A quiet row title, not a card heading: adding a device is an occasional
  // action beneath the device list, so it should not compete with that list.
  cardTitle: { margin: 0, fontSize: text.bodySize, lineHeight: text.bodyLeading, fontWeight: 500 },
  actions: { display: 'flex', flexWrap: 'wrap', gap: space[2] },
  callout: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    padding: space[3],
    borderRadius: radius.medium,
    backgroundColor: colors.secondaryBackground,
  },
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

/** Requests already waiting, reachable from inside Settings or the console. */
export function E2eeWaitingRequestsCallout() {
  const { t } = useTranslation();
  const requests = useE2eeDeviceRequests();
  if (!requests || requests.count === 0) return null;
  return (
    <div data-testid="e2ee-waiting-requests" {...stylex.props(styles.callout)}>
      <span>{t('e2ee.addDevice.waiting', { count: requests.count })}</span>
      <Button size="small" variant="secondary" onClick={requests.review}>
        {t('e2ee.joinRequest.review')}
      </Button>
    </div>
  );
}
