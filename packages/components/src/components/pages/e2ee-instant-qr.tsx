import * as stylex from '@stylexjs/stylex';
import { ChevronDown, Smartphone } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { Button } from '@lody/ui/button';
import { Card } from '@lody/ui/card';
import { Collapsible } from '@lody/ui/collapsible';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { E2eeAccountPairingApprove } from './e2ee-account-pairing';
import { canAddPhone, E2eeAddPhoneDialog } from './e2ee-add-phone';
import { useE2eeDeviceRequests } from './e2ee-device-requests';

const styles = stylex.create({
  card: { display: 'flex', flexDirection: 'column', gap: space[3] },
  // A quiet row title, not a card heading: adding a device is an occasional
  // action beneath the device list, so it should not compete with that list.
  cardTitle: { margin: 0, fontSize: text.bodySize, lineHeight: text.bodyLeading, fontWeight: 500 },
  cardLead: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  phone: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: space[3] },
  disclosure: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    paddingTop: space[3],
  },
  // A long label wraps inside the card on a narrow phone instead of running past it.
  disclosureTrigger: {
    alignSelf: 'flex-start',
    maxWidth: '100%',
    whiteSpace: 'normal',
    textAlign: 'start',
  },
  disclosureIcon: { flexShrink: 0 },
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

type AddDeviceRuntime = Pick<
  E2eeWorkspaceRuntime,
  | 'accountPairingCode'
  | 'subscribeAccountPairingApproval'
  | 'inspectAccountPairing'
  | 'approveAccountPairing'
  | 'declineAccountPairing'
  | 'approveAutomaticPairing'
>;

/**
 * The Add device card in the encryption settings, below the device list. Adding a device
 * usually needs no visit here: the new phone or computer signs in and opens an encrypted
 * workspace, and this device opens an approval window by itself. The card says so, and keeps
 * the two fallbacks one step away: a QR code a phone can scan, and a pairing code entered by
 * hand for a request that did not reach this device.
 */
export function E2eeAddDeviceCard(props: { runtime: AddDeviceRuntime }) {
  const { t } = useTranslation();
  const requests = useE2eeDeviceRequests();
  const [addingPhone, setAddingPhone] = useState(false);
  const addPhone = !useIsHandheldScanner() && canAddPhone(props.runtime);
  const manual = Boolean(
    props.runtime.inspectAccountPairing && props.runtime.approveAccountPairing
  );
  // A host that can approve neither way has no device to add here.
  if (!manual && !props.runtime.approveAutomaticPairing) return null;
  return (
    <Card.Root data-testid="e2ee-add-device">
      <div {...stylex.props(styles.card)}>
        <p {...stylex.props(styles.cardTitle)}>{t('e2ee.addDevice.title')}</p>
        <p {...stylex.props(styles.cardLead)}>{t('e2ee.addDevice.lead')}</p>
        {requests && requests.count > 0 && <E2eeWaitingRequestsCallout />}
        {addPhone && (
          <div {...stylex.props(styles.phone)}>
            <Button
              variant="secondary"
              size="small"
              data-testid="e2ee-add-phone"
              onClick={() => setAddingPhone(true)}
            >
              <Smartphone size={16} aria-hidden="true" />
              {t('e2ee.addDevice.phoneQr')}
            </Button>
            <E2eeAddPhoneDialog
              open={addingPhone}
              onOpenChange={setAddingPhone}
              runtime={props.runtime}
            />
          </div>
        )}
      </div>
      {manual && (
        <Collapsible.Root>
          <div {...stylex.props(styles.disclosure)}>
            <Collapsible.Trigger
              render={
                <Button
                  variant="ghost"
                  size="small"
                  height="auto"
                  data-testid="e2ee-add-device-manual"
                  xstyle={styles.disclosureTrigger}
                />
              }
            >
              {t('e2ee.addDevice.manual')}
              <ChevronDown size={14} aria-hidden="true" {...stylex.props(styles.disclosureIcon)} />
            </Collapsible.Trigger>
            <Collapsible.Panel>
              <E2eeAccountPairingApprove runtime={props.runtime} embedded />
            </Collapsible.Panel>
          </div>
        </Collapsible.Root>
      )}
    </Card.Root>
  );
}

/** Requests already waiting, reachable from inside Settings or the console: the new
 * device's pairing code is entered there. */
export function E2eeWaitingRequestsCallout() {
  const { t } = useTranslation();
  const requests = useE2eeDeviceRequests();
  if (!requests || requests.count === 0) return null;
  return (
    <div data-testid="e2ee-waiting-requests" {...stylex.props(styles.callout)}>
      <span>{t('e2ee.addDevice.waiting', { count: requests.count })}</span>
      <Button size="small" variant="secondary" onClick={requests.review}>
        {t('e2ee.auto.review')}
      </Button>
    </div>
  );
}
