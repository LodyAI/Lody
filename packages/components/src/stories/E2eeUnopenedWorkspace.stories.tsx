import type { Meta, StoryObj } from '@storybook/react';
import { createStore, Provider } from 'jotai';
import { useState } from 'react';
import {
  CLOUD_PLATFORM_CAPABILITIES,
  createLocalPlatformProvider,
  createStaticStore,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { E2eeUnopenedWorkspaceNotice } from '@/components/e2ee-unopened-workspace-notice';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '@/hooks/use-mobile';
import { isSyntheticPhone, syntheticDevice, type SyntheticDevice } from './synthetic-device';

/** Home of another workspace, over a host that keeps no identity for these. `allowed`: this
 * device asked to join them, and was allowed after the person had left the invitation. */
function Home({
  on,
  names,
  allowed = false,
}: {
  on: SyntheticDevice;
  names: readonly string[];
  allowed?: boolean;
}) {
  const [platform] = useState(() => ({
    ...createLocalPlatformProvider({
      session: createStaticStore({
        status: 'authenticated',
        user: { id: 'story-lin', name: 'Lin Xiao', email: 'lin@example.com', image: null },
      }),
      workspaces: createStaticStore({
        status: 'ready',
        workspaces: names.map((name, index) => ({
          id: `story-unopened-${index}`,
          name,
          slug: `unopened-${index}`,
          role: 'member',
          contentMode: 'e2ee',
          contentModeVersion: 1,
          genesisHash: `${index}`.repeat(64),
        })),
        activeWorkspaceId: null,
      }),
    }),
    capabilities: CLOUD_PLATFORM_CAPABILITIES,
    cloudApi: {
      useQueryState: () => ({ data: { state: 'committed' }, error: null, retry: () => {} }),
    } as never,
    // Partial host: only what tells whether a workspace opens here.
    e2eeWorkspaces: {
      runtime: {
        pendingMemberJoin: async (workspaceId: string) =>
          allowed ? { offer: { workspaceId, token: '33'.repeat(32) }, requestId: 'r1' } : null,
        readIdentity: async () => {
          throw Object.assign(new Error('e2ee_missing-binding'), { code: 'missing-binding' });
        },
      },
    } as never,
  }));
  const [store] = useState(() => createStore());
  const phone = isSyntheticPhone(on);
  const Layout = phone ? ForceMobileLayoutProvider : ForceDesktopLayoutProvider;
  return (
    <PlatformContext.Provider value={platform}>
      <Provider store={store}>
        <Layout force>
          <div style={{ maxWidth: phone ? 390 : 768, margin: '0 auto', padding: 16 }}>
            <E2eeUnopenedWorkspaceNotice>
              <p>The next Home card</p>
            </E2eeUnopenedWorkspaceNotice>
          </div>
        </Layout>
      </Provider>
    </PlatformContext.Provider>
  );
}

const meta = {
  title: 'Pages/EncryptedWorkspace/UnopenedWorkspace',
  component: Home,
  parameters: { layout: 'fullscreen' },
  args: { on: 'iphone', names: ['Acme'] },
  beforeEach: ({ args }) => {
    localStorage.removeItem('lody.e2ee.unopenedHidden.v1');
    return syntheticDevice(args.on);
  },
} satisfies Meta<typeof Home>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Phone: Story = {};
export const Computer: Story = { args: { on: 'mac' } };
/** Nobody else is needed: opening it leads back to the invitation, which finishes. */
export const Allowed: Story = { args: { allowed: true } };
export const AllowedOnComputer: Story = { args: { allowed: true, on: 'mac' } };
/** Hide one, and the next takes its place. */
export const SeveralWait: Story = { args: { names: ['Acme', 'Studio'] } };
export const LongName: Story = {
  args: { names: ['International Research and Development Cooperative of Northern Provinces'] },
};
