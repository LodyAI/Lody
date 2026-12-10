import * as stylex from '@stylexjs/stylex';
import { ChevronDown } from 'lucide-react';
import { useLayoutEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { Button } from '@lody/ui/button';
import { Card } from '@lody/ui/card';
import { Collapsible } from '@lody/ui/collapsible';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import { holdPrivateTelemetrySurface } from '@/lib/posthog-privacy';
import { E2eeAccountPairingApprove } from './e2ee-account-pairing';
import { useE2eeDeviceRequests } from './e2ee-device-requests';

/** Pauses session recording while a pairing secret or approval is on screen. */
export function usePairingPrivacy() {
  useLayoutEffect(() => {
    const release = holdPrivateTelemetrySurface();
    // Layout cleanup precedes host removal. Restart recording only after the
    // commit has removed the private DOM, including a portal's exit transition.
    return () => {
      queueMicrotask(release);
    };
  }, []);
}
export function PrivatePairingSurface({ children }: { children: ReactNode }) {
  usePairingPrivacy();
  return <>{children}</>;
}

const styles = stylex.create({
  card: { display: 'flex', flexDirection: 'column', gap: space[3] },
  cardLead: { margin: 0, color: colors.secondaryLabel },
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
  | 'inspectAccountPairing'
  | 'approveAccountPairing'
  | 'declineAccountPairing'
  | 'approveAutomaticPairing'
>;

/**
 * The Add device card in the encryption settings. A new device signs in and opens an encrypted
 * workspace; this device then asks for the pairing code it shows. A request that
 * did not reach this device can still be approved with that code, entered below.
 */
export function E2eeAddDeviceCard(props: { runtime: AddDeviceRuntime }) {
  const { t } = useTranslation();
  const requests = useE2eeDeviceRequests();
  const manual = Boolean(
    props.runtime.inspectAccountPairing && props.runtime.approveAccountPairing
  );
  // A host that can approve neither way has no device to add here.
  if (!manual && !props.runtime.approveAutomaticPairing) return null;
  return (
    <Card.Root data-testid="e2ee-add-device">
      <div {...stylex.props(styles.card)}>
        <Card.Title>{t('e2ee.addDevice.title')}</Card.Title>
        <p {...stylex.props(styles.cardLead)}>{t('e2ee.addDevice.lead')}</p>
        {requests && requests.count > 0 && <E2eeWaitingRequestsCallout />}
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
