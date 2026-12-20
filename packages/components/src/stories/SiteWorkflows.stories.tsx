import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { fn, userEvent } from 'storybook/test';
import type { MachineId } from '@lody/shared';
import { DesktopMachineMenu } from '@/components/sessions/desktop-run-config-menu';

export default {
  title: 'Site/Workflows',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;

const styles = stylex.create({
  trigger: { padding: 32, display: 'flex', height: '100dvh', alignItems: 'flex-end' },
});

// Synthetic resource snapshots for the three machines in the landing page example.
const mac = 'mac' as MachineId;
export const Machines: StoryObj = {
  render: () => (
    <div {...stylex.props(styles.trigger)}>
      <DesktopMachineMenu
        value={'mini' as MachineId}
        visibleLocalMachineId={mac}
        options={[
          {
            value: mac,
            label: 'MacBook Pro',
            resources: { cp: 340, cc: 14, mu: 184, mt: 360, df: 4120, dt: 10240 },
          },
          {
            value: 'win' as MachineId,
            label: 'Windows 11',
            resources: { cp: 1408, cc: 16, mu: 268, mt: 320, df: 1250, dt: 5120 },
          },
          {
            value: 'linux' as MachineId,
            label: 'Linux · build-01',
            resources: { cp: 384, cc: 32, mu: 128, mt: 640, df: 8200, dt: 10240 },
          },
          {
            value: 'mini' as MachineId,
            label: 'Mac mini',
            resources: { cp: 64, cc: 10, mu: 46, mt: 160, df: 1860, dt: 2560 },
          },
        ]}
        onChange={fn()}
        onAddMachine={fn()}
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    await userEvent.click(
      canvasElement.querySelector<HTMLButtonElement>('[data-testid="chat-machine-trigger"]')!
    );
  },
};
