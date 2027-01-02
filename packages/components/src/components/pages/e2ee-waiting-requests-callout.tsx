import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import { useE2eeDeviceRequests } from './e2ee-device-requests';

const styles = stylex.create({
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
