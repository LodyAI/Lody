import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import {
  CLOUD_PLATFORM_CAPABILITIES,
  LOCAL_PLATFORM_CAPABILITIES,
  createStaticStore,
  type PlatformProvider,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import type { SyncDiagnosticsDeploymentMode } from '@lody/shared/sync-diagnostics';
import { CompactSection } from '@/components/settings/compact-layout';
import { SyncDiagnosticsRow } from '@/components/settings/sync-diagnostics-row';

const storyLayout = stylex.create({
  frame: {
    width: '640px',
    backgroundColor: 'hsl(var(--background) / 1)',
    padding: 'calc(var(--spacing) * 4)',
  },
});

function makePlatform(kind: 'cloud' | 'local'): PlatformProvider {
  return {
    kind,
    identity: {
      session: createStaticStore({ status: 'unauthenticated' }),
      signOut: async () => {},
    },
    workspaces: {
      state: createStaticStore({
        status: 'ready',
        workspaces: [],
        activeWorkspaceId: null,
      }),
      setActive: async () => {},
    },
    capabilities: kind === 'cloud' ? CLOUD_PLATFORM_CAPABILITIES : LOCAL_PLATFORM_CAPABILITIES,
    cloudApi: null,
    sync: { mode: kind },
  };
}

function Harness({
  platformKind,
  deploymentMode,
  withExporter,
  mobile = false,
}: {
  platformKind: 'cloud' | 'local';
  deploymentMode?: SyncDiagnosticsDeploymentMode;
  withExporter: boolean;
  mobile?: boolean;
}) {
  const platform = makePlatform(platformKind);
  return (
    <PlatformContext.Provider value={platform}>
      <div {...stylex.props(storyLayout.frame)}>
        {mobile ? (
          <SyncDiagnosticsRow
            mobile
            deploymentMode={deploymentMode}
            onExportLocal={withExporter ? async () => {} : undefined}
          />
        ) : (
          <CompactSection title="Diagnostics">
            <SyncDiagnosticsRow
              deploymentMode={deploymentMode}
              onExportLocal={withExporter ? async () => {} : undefined}
            />
          </CompactSection>
        )}
      </div>
    </PlatformContext.Provider>
  );
}

const meta = {
  title: 'Settings/SyncDiagnosticsRow',
  component: Harness,
  parameters: { layout: 'centered' },
} satisfies Meta<typeof Harness>;

export default meta;
type Story = StoryObj<typeof meta>;

export const CloudDefaultOptOut: Story = {
  args: {
    platformKind: 'cloud',
    deploymentMode: 'cloud',
    withExporter: true,
  },
};

export const LocalOssExportOnly: Story = {
  args: {
    platformKind: 'local',
    deploymentMode: 'local',
    withExporter: true,
  },
};

export const SelfhostExportOnly: Story = {
  args: {
    platformKind: 'cloud',
    deploymentMode: 'selfhost',
    withExporter: true,
  },
};

export const MobileCloud: Story = {
  args: {
    platformKind: 'cloud',
    deploymentMode: 'cloud',
    withExporter: true,
    mobile: true,
  },
};
