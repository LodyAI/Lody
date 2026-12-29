import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import type { MachineId } from '@lody/shared';
import { useOpenSettings } from '@/hooks/use-open-settings';

export function MachineSettingsLink({
  machineId,
  machineName,
  size = 'mini',
}: {
  machineId: MachineId;
  machineName?: string;
  size?: 'mini' | 'small';
}) {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  return (
    <Button
      type="button"
      variant="secondary"
      size={size}
      onClick={() => openSettings('machines', { machineId })}
    >
      {machineName
        ? t('settings.machines.openNamedSettings', 'Open {{machine}} settings', {
            machine: machineName,
          })
        : t('settings.machines.openSettings', 'Open machine settings')}
    </Button>
  );
}
