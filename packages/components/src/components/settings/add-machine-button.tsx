import * as stylex from '@stylexjs/stylex';
import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Button } from '@lody/ui/button';
import { Tooltip } from '@lody/ui/tooltip';
import type { MachinePairingUnavailableReason } from '@/components/chat/use-machine-pairing-flow';

const styles = stylex.create({
  icon14: { width: '14px', height: '14px' },
  tooltipAnchor: { display: 'inline-flex', flexShrink: 0 },
});

export function formatMachinePairingUnavailableReason(
  reason: MachinePairingUnavailableReason,
  t: TFunction
): string {
  return reason === 'local_only'
    ? t(
        'settings.machines.addMachine.unavailableLocalOnly',
        'Connecting other machines needs a Lody account. This build only runs on this computer.'
      )
    : t(
        'settings.machines.addMachine.unavailableEncrypted',
        'This device cannot create connection commands for an encrypted workspace.'
      );
}

/** Settings → Machines' entry to the shared Connect machine dialog. */
export function AddMachineButton({
  unavailableReason,
  onClick,
  variant = 'primary',
}: {
  unavailableReason: MachinePairingUnavailableReason | null;
  onClick: () => void;
  variant?: 'primary' | 'secondary';
}) {
  const { t } = useTranslation();
  const button = (
    <Button
      type="button"
      size="small"
      variant={variant}
      data-testid="settings-add-machine"
      disabled={unavailableReason !== null}
      onClick={onClick}
    >
      <Plus {...stylex.props(styles.icon14)} aria-hidden="true" />
      {t('machinePairing.addMachine', 'Add machine')}
    </Button>
  );
  if (unavailableReason === null) return button;
  const reason = formatMachinePairingUnavailableReason(unavailableReason, t);
  // A disabled button receives no pointer events; the wrapper carries the reason.
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        render={
          <span {...stylex.props(styles.tooltipAnchor)}>
            {button}
          </span>
        }
      />
      <Tooltip.Content>{reason}</Tooltip.Content>
    </Tooltip.Root>
  );
}
