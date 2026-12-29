import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react-vite';
import type { IosSimulatorDevice } from '@lody/shared';
import { fn } from 'storybook/test';
import { DevicePreviewPlatformContext } from '@/components/sessions/ios-simulator/device-preview-cache';
import {
  IosSimulatorPanelView,
  type IosSimulatorPanelViewProps,
} from '@/components/sessions/ios-simulator/session-ios-simulator-panel';
import {
  getIosSimulatorControlAvailability,
  toIosSimulatorCatalog,
} from '@/lib/ios-simulator/ios-simulator-model';
import { Drawer, DrawerContent, DrawerTitle } from '@/ui/drawer';
import { VaulDrawerBody } from '@/components/mobile/vaul-drawer-edge-back-zone';

const storyLayout = stylex.create({
  popup: {
    width: '100%',
    maxWidth: 'none',
    inset: 'calc(var(--spacing) * 0)',
    borderRadius: 0,
    borderStyle: 'solid',
    borderTopWidth: 0,
    borderRightWidth: 0,
    borderBottomWidth: 0,
    borderLeftWidth: 0,
  },
  frameBase: {
    borderLeftStyle: 'solid',
    borderLeftWidth: '1px',
    borderColor: 'hsl(var(--border) / 1)',
    backgroundColor: 'hsl(var(--background) / 1)',
  },
  md: { height: '720px', width: '460px' },
  lg: { height: '720px', width: '680px' },
  sm: { height: '560px', width: '300px' },
});

const IOS_18 = 'com.apple.CoreSimulator.SimRuntime.iOS-18-2';
const IOS_17 = 'com.apple.CoreSimulator.SimRuntime.iOS-17-5';
const WATCH_11 = 'com.apple.CoreSimulator.SimRuntime.watchOS-11-2';
const dev = (
  udid: string,
  name: string,
  deviceType: string,
  runtime = IOS_18,
  extra: Partial<IosSimulatorDevice> = {}
): IosSimulatorDevice => ({
  udid,
  name,
  runtime,
  deviceType: `com.apple.CoreSimulator.SimDeviceType.${deviceType}`,
  state: 'Shutdown',
  available: true,
  occupancy: 'available',
  ...extra,
});
const devices: IosSimulatorDevice[] = [
  dev('iphone-16-pro', 'iPhone 16 Pro', 'iPhone-16-Pro', IOS_18, { state: 'Booted' }),
  dev('iphone-16', 'iPhone 16', 'iPhone-16'),
  dev('ipad-pro', 'iPad Pro 13-inch (M4)', 'iPad-Pro-13-inch-M4', IOS_18, {
    state: 'Booted',
    occupancy: 'other-session',
  }),
  dev('iphone-15', 'iPhone 15', 'iPhone-15', IOS_17, {
    available: false,
    unavailableReason: 'The iOS 17.5 runtime is not installed.',
  }),
  dev('watch-ultra', 'Apple Watch Ultra 2 (49mm)', 'Apple-Watch-Ultra-2-49mm', WATCH_11),
];

const SAMPLE_VIEWER_URL = `data:text/html,${encodeURIComponent(
  '<body style="margin:0;height:100vh;display:grid;place-items:center;background:linear-gradient(160deg,#1c3d7a,#6a2c70);color:#fff;font:600 17px -apple-system,system-ui">9:41</body>'
)}`;
const ready = (transport: 'local' | 'remote') =>
  ({
    phase: 'ready',
    udid: 'iphone-16-pro',
    operationId: 'op-1',
    viewerUrl: SAMPLE_VIEWER_URL,
    viewerOrigin: '*',
    transport,
  }) as const;

const controls: NonNullable<IosSimulatorPanelViewProps['controls']> = {
  controlsSupported: true,
  unsupportedHint: 'Update Lody on Studio to use simulator controls',
  availability: getIosSimulatorControlAvailability({
    family: 'iphone',
    deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro',
  }),
  canAttach: true,
  viewMode: 'device',
  fullscreen: false,
  canFullscreen: true,
  onControl: fn(),
  onScreenshot: fn(),
  onViewModeChange: fn(),
  onToggleFullscreen: fn(),
};

const baseArgs: IosSimulatorPanelViewProps = {
  machineName: 'Studio',
  blocker: null,
  catalog: { phase: 'ready', ...toIosSimulatorCatalog(devices) },
  selectedUdid: 'iphone-16-pro',
  status: { phase: 'idle' },
  actions: {
    onSelectDevice: fn(),
    onPickerOpenChange: fn(),
    onRefresh: fn(),
    onStart: fn(),
    onCancel: fn(),
    onStop: fn(),
    onRestore: fn(),
    onRetry: fn(),
    onCopyDiagnostics: fn(),
    onViewerStateChange: fn(),
  },
};

const meta = {
  title: 'Sessions/iOS Simulator/Panel',
  component: IosSimulatorPanelView,
  parameters: { layout: 'fullscreen' },
  decorators: [
    (Story) => (
      <div {...stylex.props(storyLayout.frameBase, storyLayout.md)}>
        <Story />
      </div>
    ),
  ],
  args: baseArgs,
} satisfies Meta<typeof IosSimulatorPanelView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ReadyToPreview: Story = {};
export const StartAndPreview: Story = { args: { selectedUdid: 'iphone-16' } };
export const Preparing: Story = {
  args: {
    selectedUdid: 'iphone-16',
    bootExpected: true,
    status: { phase: 'preparing', udid: 'iphone-16', operationId: 'op-2', stage: 'booting' },
  },
};
export const PreviewingLocal: Story = {
  args: { status: ready('local'), viewerState: 'ready', controls },
};
export const PreviewingRemote: Story = {
  args: { status: ready('remote'), viewerState: 'ready', controls },
};
export const WideControls: Story = {
  decorators: [
    (Story) => (
      <div {...stylex.props(storyLayout.frameBase, storyLayout.lg)}>
        <Story />
      </div>
    ),
  ],
  args: { status: ready('local'), viewerState: 'ready', controls },
};
export const ScreenOnly: Story = {
  args: {
    status: ready('local'),
    viewerState: 'ready',
    controls: { ...controls, viewMode: 'screen' },
  },
};
export const ControlsNeedUpdate: Story = {
  args: {
    status: ready('local'),
    viewerState: 'ready',
    controls: { ...controls, controlsSupported: false },
  },
};
export const MobileControlsMenu: Story = {
  decorators: [
    (Story) => (
      <Drawer direction="right" open repositionInputs={false}>
        <DrawerContent xstyle={storyLayout.popup} aria-describedby={undefined}>
          <DrawerTitle visuallyHidden>iOS Simulator</DrawerTitle>
          <VaulDrawerBody topInset="0px">
            <Story />
          </VaulDrawerBody>
        </DrawerContent>
      </Drawer>
    ),
  ],
  args: { status: ready('remote'), viewerState: 'ready', controls, controlsLayout: 'menu' },
};
export const ViewerDisconnected: Story = {
  args: { status: ready('remote'), viewerState: 'disconnected' },
};
export const SwitchingDevices: Story = {
  args: { selectedUdid: 'iphone-16', status: ready('remote') },
};
export const OccupiedByAnotherSession: Story = { args: { selectedUdid: 'ipad-pro' } };
export const UnavailableDevice: Story = { args: { selectedUdid: 'iphone-15' } };
export const Closed: Story = {
  args: {
    status: { phase: 'closed', udid: 'iphone-16-pro', operationId: 'op-1', transport: 'remote' },
  },
};
export const Failed: Story = {
  args: {
    status: {
      phase: 'failed',
      udid: 'iphone-16-pro',
      operationId: 'op-1',
      error: { code: 'failed', message: 'simctl io exited with status 1' },
    },
  },
};
export const TimedOut: Story = {
  args: {
    status: {
      phase: 'failed',
      udid: 'iphone-16-pro',
      operationId: 'op-1',
      error: { code: 'timeout' },
    },
  },
};
export const LoadingCatalog: Story = {
  args: { catalog: { phase: 'loading' }, selectedUdid: null },
};
export const XcodeMissing: Story = {
  args: {
    selectedUdid: null,
    catalog: {
      phase: 'error',
      error: { code: 'environment', message: 'xcrun: error: unable to find utility "simctl"' },
    },
  },
};
export const NoSimulators: Story = {
  args: { selectedUdid: null, catalog: { phase: 'ready', runtimes: [], devices: [] } },
};
export const MachineOffline: Story = {
  args: { blocker: 'offline', catalog: { phase: 'loading' }, selectedUdid: null },
};
export const UpdateLodyOnMac: Story = {
  args: { blocker: 'upgrade-required', catalog: { phase: 'loading' }, selectedUdid: null },
};
export const Narrow: Story = {
  decorators: [
    (Story) => (
      <div {...stylex.props(storyLayout.frameBase, storyLayout.sm)}>
        <Story />
      </div>
    ),
  ],
  args: { status: ready('local'), viewerState: 'ready', controls },
};

const androidCatalog = toIosSimulatorCatalog([
  {
    udid: 'Pixel_A',
    name: 'Pixel A',
    runtime: 'Android',
    deviceType: 'AVD',
    state: 'Booted',
    available: true,
    occupancy: 'available',
  },
]);
const androidArgs: Partial<IosSimulatorPanelViewProps> = {
  catalog: { phase: 'ready', ...androidCatalog },
  selectedUdid: 'Pixel_A',
  status: { ...ready('remote'), udid: 'Pixel_A' },
  viewerState: 'ready',
};
export const AndroidQuality: Story = {
  render: (args) => (
    <DevicePreviewPlatformContext.Provider value="android">
      <IosSimulatorPanelView {...args} quality={{ onChange: fn() }} />
    </DevicePreviewPlatformContext.Provider>
  ),
  args: androidArgs,
};
export const AndroidStopPreview: Story = {
  render: (args) => (
    <DevicePreviewPlatformContext.Provider value="android">
      <IosSimulatorPanelView {...args} />
    </DevicePreviewPlatformContext.Provider>
  ),
  args: { ...androidArgs, controlsLayout: 'menu' },
};
