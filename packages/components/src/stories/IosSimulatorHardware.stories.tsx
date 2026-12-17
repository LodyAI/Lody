import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { IosSimulatorDeviceFrame } from '@/components/sessions/ios-simulator/ios-simulator-viewer';
import type { SimTurns } from '@/lib/ios-simulator/ios-simulator-model';

type DeviceArgs = { screenAspect: number; turns: SimTurns; bezel: boolean };

function Device({ screenAspect, turns, bezel }: DeviceArgs) {
  return (
    <div style={{ height: 560, width: 420, display: 'flex' }}>
      <IosSimulatorDeviceFrame
        screenAspect={screenAspect}
        turns={turns}
        bezel={bezel}
        onPress={fn()}
        buttonLabel={(b) => b}
      >
        <div
          style={{
            width: '100%',
            height: '100%',
            background: 'linear-gradient(160deg,#1c3d7a,#6a2c70)',
          }}
        />
      </IosSimulatorDeviceFrame>
    </div>
  );
}

const meta = {
  title: 'Sessions/iOS Simulator/Hardware',
  component: Device,
  args: { screenAspect: 1206 / 2622, turns: 0, bezel: false },
} satisfies Meta<typeof Device>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ScreenOnly: Story = {};

export const NativeScreenEdges: Story = {
  args: { bezel: true },
  render: (args) => (
    <div style={{ height: 787.5, width: 423.5, display: 'flex' }}>
      <IosSimulatorDeviceFrame
        exterior={{
          geometry: {
            width: 454,
            height: 908,
            screen: { x: 27, y: 18, width: 400, height: 872, radius: 62 },
            buttons: [],
          },
          imageUrl: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="454" height="908"><rect x="9" width="436" height="908" rx="80" fill="black"/></svg>')}`,
        }}
        screenAspect={400 / 872}
        turns={args.turns}
        bezel={args.bezel}
        buttonLabel={(b) => b}
      >
        <iframe
          title="Synthetic black simulator screen"
          sandbox=""
          srcDoc="<body style='margin:0;background:black'></body>"
          style={{ display: 'block', width: '100%', height: '100%', border: 0 }}
        />
      </IosSimulatorDeviceFrame>
    </div>
  ),
};
