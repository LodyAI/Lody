import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import type { MachineId } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { space } from '@lody/ui/tokens/scales.stylex';
import { useEnableLocalAgent } from '@/hooks/use-enable-local-agent';

const styles = stylex.create({
  row: { display: 'flex', alignItems: 'center', gap: space[2] },
});

/**
 * Actions for a folder step blocked because **Run local agent** is off: turn it
 * on and continue with the ready machine, or open the setting.
 */
export function LocalAgentDisabledActions({
  onReady,
}: {
  onReady: (machineId: MachineId) => void;
}) {
  const { t } = useTranslation();
  const { starting, enableThenRetry, openSetting } = useEnableLocalAgent();
  return (
    <div {...stylex.props(styles.row)}>
      <Button
        type="button"
        variant="primary"
        size="small"
        disabled={starting}
        onClick={() => {
          void enableThenRetry(async (machineId) => onReady(machineId));
        }}
      >
        {starting
          ? t('localAgent.enable.startingShort', 'Starting…')
          : t('localAgent.enable.action', 'Turn on local agent')}
      </Button>
      <Button type="button" variant="link" size="small" onClick={openSetting}>
        {t('localAgent.enable.openSettings', 'Open settings')}
      </Button>
    </div>
  );
}
