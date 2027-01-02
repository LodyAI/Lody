import * as stylex from '@stylexjs/stylex';
import { Monitor, Smartphone } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Menu } from '@lody/ui/menu';
import { space } from '@lody/ui/tokens/scales.stylex';
import { useE2eeDeviceRequests } from './pages/e2ee-device-requests';

const styles = stylex.create({
  // The workspace menu's rows put their label right behind the avatars above them.
  item: { gap: space[1.5] },
});

/** The workspace menu's way to open encrypted workspaces on another device. */
export function E2eeAddDeviceMenuItems() {
  const { t } = useTranslation();
  const requests = useE2eeDeviceRequests();
  return (
    <>
      {requests?.addPhone && (
        <Menu.Item xstyle={styles.item} icon={Smartphone} onClick={requests.addPhone}>
          {t('e2ee.addPhone.action')}
        </Menu.Item>
      )}
      {requests?.addComputer && (
        <Menu.Item xstyle={styles.item} icon={Monitor} onClick={requests.addComputer}>
          {t('e2ee.setup.addComputer')}
        </Menu.Item>
      )}
    </>
  );
}
