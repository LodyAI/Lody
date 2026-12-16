import type { Meta, StoryObj } from '@storybook/react';
import { useTranslation } from 'react-i18next';
import type { MachinePairingUnavailableReason } from '@/components/chat/use-machine-pairing-flow';
import {
  AddMachineButton,
  formatMachinePairingUnavailableReason,
} from '@/components/settings/add-machine-button';
import { SettingsEmptyState } from '@/components/settings/compact-layout';

function MachinesEmptyState({
  unavailableReason,
}: {
  unavailableReason: MachinePairingUnavailableReason | null;
}) {
  const { t } = useTranslation();
  return (
    <SettingsEmptyState
      title={t('workspace.machines.empty', 'No machines connected')}
      description={
        unavailableReason
          ? formatMachinePairingUnavailableReason(unavailableReason, t)
          : t(
              'settings.machines.addMachine.emptyDescription',
              'Connect a server or another computer with one command.'
            )
      }
      action={<AddMachineButton unavailableReason={unavailableReason} onClick={() => {}} />}
    />
  );
}

const meta = {
  title: 'Settings/AddMachine',
  component: AddMachineButton,
  args: { unavailableReason: null, onClick: () => {} },
} satisfies Meta<typeof AddMachineButton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const HeaderAction: Story = {};

export const UnavailableLocalOnly: Story = {
  args: { unavailableReason: 'local_only' },
};

export const UnavailableEncrypted: Story = {
  args: { unavailableReason: 'e2ee_unsupported' },
};

export const EmptyState: Story = {
  render: () => <MachinesEmptyState unavailableReason={null} />,
};

export const EmptyStateLocalOnly: Story = {
  render: () => <MachinesEmptyState unavailableReason="local_only" />,
};
